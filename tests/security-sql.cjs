const { PGlite } = require('@electric-sql/pglite');
const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const schoolA = uuid(100), schoolB = uuid(200);
let checks = 0;
(async () => {
  const db = new PGlite({ extensions: { pgcrypto } });
  try {
    await db.exec(`
      CREATE SCHEMA auth;
      CREATE ROLE anon NOLOGIN;
      CREATE ROLE authenticated NOLOGIN;
      CREATE TABLE auth.users (id UUID PRIMARY KEY, email TEXT, email_confirmed_at TIMESTAMPTZ, encrypted_password TEXT,
        raw_user_meta_data JSONB DEFAULT '{}', updated_at TIMESTAMPTZ DEFAULT now());
      CREATE FUNCTION auth.jwt() RETURNS JSONB LANGUAGE SQL STABLE AS
        $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      CREATE FUNCTION auth.uid() RETURNS UUID LANGUAGE SQL STABLE AS $$ SELECT (auth.jwt()->>'sub')::uuid $$;
      CREATE SCHEMA storage;
      CREATE TABLE storage.buckets (id TEXT PRIMARY KEY, name TEXT, public BOOLEAN,
        file_size_limit BIGINT, allowed_mime_types TEXT[]);
      CREATE TABLE storage.objects (id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        bucket_id TEXT NOT NULL, name TEXT NOT NULL);
      ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
      CREATE FUNCTION storage.foldername(value TEXT) RETURNS TEXT[] LANGUAGE SQL IMMUTABLE AS
        $$ SELECT string_to_array(value, '/') $$;
      GRANT USAGE ON SCHEMA storage TO anon, authenticated;
      GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated;
      GRANT SELECT ON storage.objects TO anon;
    `);
    const setup = fs.readFileSync(path.join(root, 'setup_supabase.sql'), 'utf8').replace(/\r\n/g, '\n');
    const schoolMigration = fs.readFileSync(path.join(root, 'migrations/20260908_02_escola_da_prova.sql'), 'utf8').replace(/\r\n/g, '\n');
    const imageMigration = fs.readFileSync(path.join(root, 'migrations/20261005_04_controle_acesso_imagens.sql'), 'utf8').replace(/\r\n/g, '\n');
    const removalMigration = fs.readFileSync(path.join(root, 'migrations/20261019_05_desativacao_professor.sql'), 'utf8').replace(/\r\n/g, '\n');
    const centralImageMigration = fs.readFileSync(path.join(root, 'supabase/migrations/20261019173319_centralizar_imagens.sql'), 'utf8').replace(/\r\n/g, '\n');
    const decorationMigration = fs.readFileSync(path.join(root, 'supabase/migrations/20261019190000_decoracoes_prova.sql'), 'utf8').replace(/\r\n/g, '\n');
    const imageOwnerReadMigration = fs.readFileSync(path.join(root, 'supabase/migrations/20261019200000_corrigir_leitura_imagens_proprias.sql'), 'utf8').replace(/\r\n/g, '\n');
    const decorationReviewMigration = fs.readFileSync(path.join(root, 'supabase/migrations/20261019210000_persistir_revisao_decoracoes.sql'), 'utf8').replace(/\r\n/g, '\n');
    const storageSetup = fs.readFileSync(path.join(root, 'setup_storage.sql'), 'utf8').replace(/\r\n/g, '\n');
    for (const contract of ['private.exam_image_links', 'private.can_read_exam_image', 'Imagens de provas: leitura vinculada']) {
      assert(imageMigration.includes(contract) && storageSetup.includes(contract), `storage setup missing ${contract}`);
    }
    assert(setup.includes(schoolMigration.split('BEGIN;')[1].replace(/COMMIT;\s*$/, '').trim()));
    // Parte anterior a escola fixa: exercita uma atualizacao com acervo legado real.
    const legacySetup = setup.split('-- Migracao 20260908_02_escola_da_prova')[0] + '\nCOMMIT;';
    await db.exec(legacySetup);
    await db.exec(`
      CREATE SCHEMA extensions;
      CREATE FUNCTION extensions.crypt(value TEXT, salt TEXT) RETURNS TEXT LANGUAGE SQL
        AS $$ SELECT public.crypt(value, salt) $$;
      CREATE FUNCTION extensions.gen_salt(kind TEXT) RETURNS TEXT LANGUAGE SQL
        AS $$ SELECT public.gen_salt(kind) $$;
    `);
    await db.exec(`GRANT USAGE ON SCHEMA public, auth TO anon, authenticated;
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.profiles, public.exams, public.schools,
        public.question_bank, public.user_invites TO authenticated;
      GRANT SELECT ON public.exams, public.profiles, public.user_invites TO anon;
      INSERT INTO public.schools(id,name) VALUES ('${schoolA}','Escola A'), ('${schoolB}','Escola B');`);
    const roles = ['master', 'school_owner', 'coordinator', 'teacher', 'print_operator', 'teacher', 'school_owner', 'coordinator', 'print_operator', 'teacher'];
    for (let i = 0; i < roles.length; i++) {
      await db.query('INSERT INTO auth.users(id,email,email_confirmed_at) VALUES ($1,$2,now())', [uuid(i + 1), `test${i + 1}@example.invalid`]);
      await db.query('UPDATE public.profiles SET role=$1, school_id=$2, school_grade=$3 WHERE id=$4', [roles[i], i === 9 ? null : i >= 5 ? schoolB : schoolA, '5A', uuid(i + 1)]);
    }
    const legacyExam = uuid(290), personalExam = uuid(291);
    await db.query('INSERT INTO exams(id,user_id) VALUES ($1,$2),($3,$4)', [legacyExam, uuid(4), personalExam, uuid(10)]);
    await db.exec(schoolMigration);
    await db.exec(imageMigration);
    await db.exec(imageMigration);
    await db.exec(storageSetup);
    assert.equal((await db.query('SELECT school_id FROM exams WHERE id=$1', [legacyExam])).rows[0].school_id, schoolA);
    assert.equal((await db.query('SELECT school_id FROM exams WHERE id=$1', [personalExam])).rows[0].school_id, null);
    checks++; console.log('OK SQL migracao preenche escola legada e preserva prova pessoal');
    async function asUser(n, sql, params = []) {
      return db.transaction(async tx => {
        await tx.exec('SET LOCAL ROLE authenticated');
        await tx.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: uuid(n), email: `test${n}@example.invalid` })]);
        return tx.query(sql, params);
      });
    }
    async function asAnon(sql, params = []) {
      return db.transaction(async tx => {
        await tx.exec('SET LOCAL ROLE anon');
        await tx.query("SELECT set_config('request.jwt.claims', '{}', true)");
        return tx.query(sql, params);
      });
    }
    async function denied(label, n, sql, params = []) {
      await assert.rejects(() => asUser(n, sql, params), undefined, label);
      checks++; console.log('OK SQL', label);
    }
    const pendingObject = `${uuid(4)}/draft/pending.png`;
    await db.query("INSERT INTO storage.objects(bucket_id,name) VALUES ('exam-images',$1)", [pendingObject]);
    assert.equal((await asUser(4, 'SELECT name FROM storage.objects WHERE name=$1', [pendingObject])).rows.length, 1);
    assert.equal((await asUser(3, 'SELECT name FROM storage.objects WHERE name=$1', [pendingObject])).rows.length, 0);
    checks++; console.log('OK SQL autor acessa upload antes da associacao e terceiros nao');
    await denied('coordenador nao promove professor a master', 3, "UPDATE profiles SET role='master' WHERE id=$1", [uuid(4)]);
    await denied('dono nao promove professor a dono', 2, "UPDATE profiles SET role='school_owner' WHERE id=$1", [uuid(4)]);
    await denied('dono nao transfere professor a outra escola', 2, 'UPDATE profiles SET school_id=$1 WHERE id=$2', [schoolB, uuid(4)]);
    await asUser(4, "UPDATE profiles SET email='outro@example.invalid',role='master' WHERE id=$1", [uuid(4)]);
    const self = (await asUser(4, 'SELECT email,role FROM profiles WHERE id=$1', [uuid(4)])).rows[0];
    assert.equal(self.role, 'teacher'); assert.equal(self.email, 'test4@example.invalid'); checks++;
    await asUser(3, "UPDATE profiles SET school_grade='5A, 5B' WHERE id=$1", [uuid(4)]); checks++;
    const exam = uuid(300);
    const examObject = `${uuid(4)}/${exam}/question.png`;
    await db.query("INSERT INTO storage.objects(bucket_id,name) VALUES ('exam-images',$1)", [examObject]);
    await asUser(4, `INSERT INTO exams(id,user_id,title,class_name,questions,total_value) VALUES ($1,$2,'Rascunho','5A',$3,'10,0')`, [
      exam, uuid(4), JSON.stringify([{ type: 'multipla', points: '10,0', imageDataUrl: `storage://exam-images/${examObject}` }]),
    ]); checks++;
    assert.equal((await asUser(4, 'SELECT school_id FROM exams WHERE id=$1', [exam])).rows[0].school_id, schoolA); checks++;
    assert.equal((await asUser(3, 'SELECT name FROM storage.objects WHERE name=$1', [examObject])).rows.length, 1);
    assert.equal((await asUser(5, 'SELECT name FROM storage.objects WHERE name=$1', [examObject])).rows.length, 0);
    assert.equal((await asUser(6, 'SELECT name FROM storage.objects WHERE name=$1', [examObject])).rows.length, 0);
    assert.equal((await asUser(10, 'SELECT name FROM storage.objects WHERE name=$1', [examObject])).rows.length, 0);
    assert.equal((await asAnon('SELECT name FROM storage.objects WHERE name=$1', [examObject])).rows.length, 0);
    checks++; console.log('OK SQL imagem da prova segue autor coordenacao escola e anonimato');
    await denied('criacao nao aceita escola forjada', 4, 'INSERT INTO exams(user_id,school_id) VALUES ($1,$2)', [uuid(4), schoolB]);
    await denied('professor nao transfere escola da prova', 4, 'UPDATE exams SET school_id=$1 WHERE id=$2', [schoolB, exam]);
    await denied('coordenador nao remove escola da prova', 3, 'UPDATE exams SET school_id=NULL WHERE id=$1', [exam]);
    await denied('master do app nao transfere acervo por PATCH', 1, 'UPDATE exams SET school_id=$1 WHERE id=$2', [schoolB, exam]);
    await denied('professor nao cria prova aprovada', 4, `INSERT INTO exams(user_id,review_status,questions,total_value) VALUES ($1,'aprovada','[{"points":"10,0"}]','10,0')`, [uuid(4)]);
    await denied('operador nao cria prova', 5, 'INSERT INTO exams(user_id) VALUES ($1)', [uuid(5)]);
    await denied('coordenador nao troca proprietario da prova', 3, 'UPDATE exams SET user_id=$1 WHERE id=$2', [uuid(3), exam]);
    const invisible = await asUser(6, 'SELECT * FROM exams WHERE id=$1', [exam]);
    assert.equal(invisible.rows.length, 0); checks++;
    await asUser(4, "UPDATE exams SET review_status='enviada' WHERE id=$1", [exam]);
    await db.exec(fs.readFileSync(path.join(root, 'migrations/20260908_03_fluxo_professor.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(root, 'migrations/20260908_03_fluxo_professor.sql'), 'utf8'));
    await denied('professor nao edita prova enviada', 4, "UPDATE exams SET title='Alterada' WHERE id=$1", [exam]);
    await denied('professor nao exclui prova enviada', 4, 'DELETE FROM exams WHERE id=$1', [exam]);
    await asUser(3, "UPDATE exams SET review_status='em_revisao' WHERE id=$1", [exam]);
    await denied('professor nao retira prova em revisao', 4, "UPDATE exams SET review_status='rascunho' WHERE id=$1", [exam]);
    await asUser(3, "UPDATE exams SET review_status='devolvida',review_notes='Rever enunciado' WHERE id=$1", [exam]);
    await asUser(4, "UPDATE exams SET title='Corrigida' WHERE id=$1", [exam]);
    assert.equal((await asUser(4, 'SELECT review_notes FROM exams WHERE id=$1', [exam])).rows[0].review_notes, 'Rever enunciado'); checks++;
    await asUser(4, "UPDATE exams SET review_status='enviada' WHERE id=$1", [exam]);
    await asUser(3, "UPDATE exams SET review_status='aprovada',locked_at=now(),reviewed_by=$1 WHERE id=$2", [uuid(3), exam]); checks++;
    const locked = await asUser(4, "UPDATE exams SET title='Proibido' WHERE id=$1 RETURNING id", [exam]);
    assert.equal(locked.rows.length, 0); checks++;
    await asUser(3, "UPDATE exams SET print_status='enviada',print_requested_by=$1 WHERE id=$2", [uuid(3), exam]);
    assert.equal((await asUser(5, 'SELECT name FROM storage.objects WHERE name=$1', [examObject])).rows.length, 1);
    checks++; console.log('OK SQL operador autorizado carrega imagens da fila de impressao');
    await asUser(5, 'SELECT public.mark_exam_printed($1)', [exam]); checks++;

    // O mesmo registro atravessa as três telas usando o banco isolado.
    {
      const vm = require('node:vm');
      const { parseHTML } = require('linkedom');
      const ExamSafety = require('../js/exam-safety.js');
      const id = uuid(305);
      const note = 'Acrescente a unidade da resposta.';
      const exactVersion = row => row ? { ...row, updated_at: row.exact_updated_at } : null;
      const readExam = async n => exactVersion((await asUser(n, 'SELECT *, updated_at::text AS exact_updated_at FROM exams WHERE id=$1', [id])).rows[0]);
      const question = text => [{ type: 'discursiva', text, points: '10,0', lines: 3 }];
      const teacher = 4, coordinator = 3, printer = 5;
      await asUser(teacher, 'INSERT INTO exams(id,user_id,title,class_name,questions,total_value) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, uuid(teacher), 'Prova fictícia de medidas', '5A', JSON.stringify(question('Qual é a medida?')), '10,0']);

      function loadPage(filename, role) {
        const { document, window } = parseHTML(fs.readFileSync(path.join(root, filename), 'utf8'));
        const select = window.HTMLSelectElement.prototype;
        if (!Object.getOwnPropertyDescriptor(select, 'value').set) Object.defineProperty(select, 'value', {
          configurable: true, get() { return this.querySelector('option[selected]')?.value || this.querySelector('option')?.value || ''; },
          set(value) { for (const option of this.querySelectorAll('option')) option.toggleAttribute('selected', option.value === String(value)); },
        });
        const location = { search: '', href: '', origin: 'https://example.invalid' };
        const auth = {
          getCurrentUser: () => ({ id: uuid(role), email: 'ficticio@example.invalid' }),
          canEditExam: () => role === teacher, canDeleteExam: () => false, hasRole: list => role === printer && list.includes('print_operator'),
          authenticatedRequest: async (target, options = {}) => {
            const url = new URL(target, location.origin);
            const payload = options.body ? JSON.parse(options.body) : {};
            if (url.pathname === '/rpc/mark_exam_printed') {
              assert.equal(payload.target_exam_id, id);
              return (await asUser(role, 'SELECT public.mark_exam_printed($1)', [id])).rows;
            }
            assert.equal(url.pathname, '/exams');
            if (options.method === 'PATCH') {
              assert.equal(url.searchParams.get('id'), 'eq.' + id);
              const keys = Object.keys(payload);
              assert(keys.every(key => /^[a-z_]+$/.test(key)));
              const values = keys.map(key => payload[key] && typeof payload[key] === 'object' ? JSON.stringify(payload[key]) : payload[key]);
              const version = url.searchParams.get('updated_at');
              assert(version?.startsWith('eq.'));
              return (await asUser(role,
                'UPDATE exams SET ' + keys.map((key, i) => key + '=$' + (i + 1)).join(',') +
                ' WHERE id=$' + (keys.length + 1) + ' AND updated_at=$' + (keys.length + 2) + ' RETURNING *, updated_at::text AS exact_updated_at',
                [...values, id, version.slice(3)])).rows.map(exactVersion);
            }
            const found = await readExam(role);
            return found ? [found] : [];
          },
        };
        const ctx = vm.createContext({ document, ExamSafety, URL, URLSearchParams, location, confirm: () => true, addEventListener() {},
          window: { location }, setTimeout() {}, clearTimeout() {}, testAuth: auth, id, note });
        for (const script of document.querySelectorAll('script:not([src])')) vm.runInContext(script.textContent, ctx, { filename });
        return { document, ctx, location, run: code => vm.runInContext(code, ctx) };
      }

      const dashboard = loadPage('dashboard.html', teacher);
      dashboard.ctx.row = await readExam(teacher);
      await dashboard.run('auth=testAuth; exams=[row]; sendToReview(id)');
      assert.equal((await readExam(coordinator)).review_status, 'enviada', dashboard.document.querySelector('#toast').textContent);

      const review = loadPage('coordenacao.html', coordinator);
      review.ctx.row = await readExam(coordinator);
      assert.equal(await review.run("auth=testAuth; reviews=[row]; updateReviewStatus(id,'devolvida',{review_notes:note,locked_at:null},'Devolvida')"), true);
      assert.equal((await readExam(teacher)).review_notes, note);

      const revised = 'Qual é a medida em centímetros?';
      const edited = await asUser(teacher, 'UPDATE exams SET questions=$1,updated_at=now() WHERE id=$2 RETURNING *, updated_at::text AS exact_updated_at',
        [JSON.stringify(question(revised)), id]);
      assert.equal(edited.rows.length, 1, 'professor corrige a mesma prova devolvida');
      dashboard.ctx.row = exactVersion(edited.rows[0]);
      await dashboard.run('exams=[row]; sendToReview(id)');
      assert.equal((await readExam(coordinator)).review_status, 'enviada', dashboard.document.querySelector('#toast').textContent);

      review.ctx.row = await readExam(coordinator);
      await review.run('reviews=[row]; approveExam(id)');
      assert.equal((await readExam(coordinator)).review_status, 'aprovada', review.document.querySelector('#toast').textContent);
      assert.equal((await asUser(teacher, 'UPDATE exams SET title=$1 WHERE id=$2 RETURNING id', ['Edição indevida', id])).rows.length, 0);
      await review.run("openPrintModal(id); document.getElementById('printCopiesInput').value='2'; sendToPrint()");
      const queued = await readExam(printer);
      assert.equal(queued?.print_status, 'enviada', review.document.querySelector('#toast').textContent);
      assert.equal(queued.print_copies, 2);

      const printQueue = loadPage('impressao.html', printer);
      printQueue.ctx.row = queued;
      printQueue.run('auth=testAuth; jobs=[row]; renderPrintQueue(); openPdf(id)');
      assert.equal(printQueue.location.href, 'print.html?id=' + id + '&from=impressao');
      assert.ok(printQueue.document.querySelector('button[aria-label="Abrir PDF"]'));

      const preview = loadPage('print.html', printer);
      preview.ctx.exam = queued;
      preview.run('currentExam=exam; renderExam(exam,true)');
      assert.match(preview.document.querySelector('.question-block').textContent, /centímetros/);

      await printQueue.run('markPrinted(id)');
      const done = await readExam(coordinator);
      assert.equal(done.print_status, 'impressa');
      assert.equal(done.printed_by, uuid(printer));
      assert.ok(done.printed_at);
      assert.deepEqual(done.review_history.map(entry => entry.action), ['enviada','devolvida','enviada','aprovada']);
      printQueue.run("document.getElementById('statusFilter').value='impressa'; renderPrintQueue()");
      assert.ok(printQueue.document.querySelector('button[aria-label="PDF bloqueado"][disabled]'));
      checks++; console.log('OK FLUXO prova fictícia: envio, devolução, correção, aprovação, prévia e impressão registrada');
    }

    const bank = uuid(301);
    const bankObject = `${uuid(4)}/bank-${bank}/shared.png`;
    await db.query("INSERT INTO storage.objects(bucket_id,name) VALUES ('exam-images',$1)", [bankObject]);
    await asUser(4, 'INSERT INTO question_bank(id,user_id,question) VALUES ($1,$2,$3)', [
      bank, uuid(4), JSON.stringify({ imageDataUrl: `storage://exam-images/${bankObject}` }),
    ]);
    assert.equal((await asUser(3, 'SELECT name FROM storage.objects WHERE name=$1', [bankObject])).rows.length, 0);
    await denied('questao nao pode receber outra escola por PATCH', 4, 'UPDATE question_bank SET school_id=$1 WHERE id=$2', [schoolB, bank]);
    await asUser(4, 'UPDATE question_bank SET school_id=$1 WHERE id=$2', [schoolA, bank]); checks++;
    assert.equal((await asUser(3, 'SELECT name FROM storage.objects WHERE name=$1', [bankObject])).rows.length, 1);
    assert.equal((await asUser(5, 'SELECT name FROM storage.objects WHERE name=$1', [bankObject])).rows.length, 1);
    assert.equal((await asUser(8, 'SELECT name FROM storage.objects WHERE name=$1', [bankObject])).rows.length, 0);
    await asUser(4, 'UPDATE question_bank SET is_public=true,school_id=NULL WHERE id=$1', [bank]);
    assert.equal((await asUser(6, 'SELECT name FROM storage.objects WHERE name=$1', [bankObject])).rows.length, 1);
    assert.equal((await asAnon('SELECT name FROM storage.objects WHERE name=$1', [bankObject])).rows.length, 0);
    checks++; console.log('OK SQL imagens do banco seguem escopos privado escolar e publico');
    const reusedExam = uuid(303);
    await asUser(6, 'INSERT INTO exams(id,user_id,class_name,questions,total_value) VALUES ($1,$2,$3,$4,$5)', [
      reusedExam, uuid(6), '5A', JSON.stringify([{ points: '1,0', imageDataUrl: `storage://exam-images/${bankObject}` }]), '1,0',
    ]);
    await asUser(4, 'UPDATE question_bank SET is_public=false WHERE id=$1', [bank]);
    assert.equal((await asUser(8, 'SELECT name FROM storage.objects WHERE name=$1', [bankObject])).rows.length, 1);
    assert.equal((await asUser(3, 'SELECT name FROM storage.objects WHERE name=$1', [bankObject])).rows.length, 0);
    checks++; console.log('OK SQL referencia storage legada permanece compativel durante a transicao');
    const token = 'a'.repeat(32);
    await asUser(2, 'INSERT INTO user_invites(email,role,school_id,token) VALUES ($1,$2,$3,$4)', ['test4@example.invalid','teacher',schoolA,token]);
    const invites = await asUser(4, 'SELECT token FROM user_invites');
    assert.equal(invites.rows.length, 0); checks++;
    await denied('convite exige email do destinatario', 6, 'SELECT accept_user_invite($1)', [token]);
    await asUser(4, 'SELECT accept_user_invite($1)', [token]); checks++;
    await denied('convite aceito nao pode ser reutilizado', 4, 'SELECT accept_user_invite($1)', [token]);
    await asUser(2, 'INSERT INTO user_invites(email,role,school_id,token,canceled_at) VALUES ($1,$2,$3,$4,now())', ['test4@example.invalid','teacher',schoolA,'b'.repeat(32)]);
    await denied('convite cancelado rejeitado', 4, 'SELECT accept_user_invite($1)', ['b'.repeat(32)]);
    assert.notEqual((await db.query("SELECT to_regprocedure('public.admin_reset_user_password(uuid)') AS fn")).rows[0].fn, null); checks++;
    await asUser(3, 'SELECT admin_reset_user_password($1)', [uuid(4)]);
    const resetTeacher = (await db.query('SELECT encrypted_password FROM auth.users WHERE id=$1', [uuid(4)])).rows[0];
    assert(resetTeacher.encrypted_password && resetTeacher.encrypted_password !== '123456');
    assert.equal((await db.query('SELECT force_password_change FROM profiles WHERE id=$1', [uuid(4)])).rows[0].force_password_change, true); checks++;
    await denied('professor nao reseta senha de outra conta', 4, 'SELECT admin_reset_user_password($1)', [uuid(6)]);
    await denied('coordenador nao reseta senha de outra escola', 3, 'SELECT admin_reset_user_password($1)', [uuid(6)]);
    await denied('gestor nao usa reset administrativo na propria conta', 1, 'SELECT admin_reset_user_password($1)', [uuid(1)]);
    // Reaplicar a migracao nao promove ninguem nem altera o acervo.
    await db.exec(fs.readFileSync(path.join(root, 'migrations/20260908_01_seguranca.sql'), 'utf8'));
    assert.equal((await db.query('SELECT role FROM profiles WHERE id=$1', [uuid(4)])).rows[0].role, 'teacher'); checks++;
    await asUser(3, "UPDATE exams SET print_status='enviada' WHERE id=$1", [exam]);
    // Transferencia permitida pelo master muda apenas o perfil e provas futuras.
    await asUser(1, 'UPDATE profiles SET school_id=$1 WHERE id=$2', [schoolB, uuid(4)]);
    for (const n of [2, 3, 5]) {
      assert.equal((await asUser(n, 'SELECT id FROM exams WHERE id=$1', [exam])).rows.length, 1);
    }
    for (const n of [7, 8, 9]) {
      assert.equal((await asUser(n, 'SELECT id FROM exams WHERE id=$1', [exam])).rows.length, 0);
    }
    assert.equal((await asUser(8, "UPDATE exams SET title='Indevido' WHERE id=$1 RETURNING id", [exam])).rows.length, 0);
    await denied('operador da nova escola nao imprime acervo antigo', 9, 'SELECT mark_exam_printed($1)', [exam]);
    await asUser(5, 'SELECT mark_exam_printed($1)', [exam]);
    assert.equal((await asUser(5, 'SELECT printed_by FROM exams WHERE id=$1', [exam])).rows[0].printed_by, uuid(5)); checks++;
    checks++; console.log('OK SQL transferencia preserva acesso da origem e impede acesso da nova escola');
    // O autor conserva a leitura das suas provas; a escola nova nao herda esse acesso.
    assert.equal((await asUser(4, 'SELECT school_id FROM exams WHERE id=$1', [exam])).rows[0].school_id, schoolA);
    const newExam = uuid(302);
    await asUser(4, 'INSERT INTO exams(id,user_id) VALUES ($1,$2)', [newExam, uuid(4)]);
    assert.equal((await asUser(7, 'SELECT school_id FROM exams WHERE id=$1', [newExam])).rows[0].school_id, schoolB);
    assert.equal((await asUser(2, 'SELECT id FROM exams WHERE id=$1', [newExam])).rows.length, 0); checks++;
    // Desvincular o autor tambem nao remove acesso institucional ao acervo.
    await asUser(1, 'UPDATE profiles SET school_id=NULL WHERE id=$1', [uuid(4)]);
    assert.equal((await asUser(3, 'SELECT id FROM exams WHERE id=$1', [exam])).rows.length, 1); checks++;
    await asUser(1, "UPDATE profiles SET school_grade='6A' WHERE id=$1", [uuid(3)]);
    assert.equal((await asUser(3, 'SELECT id FROM exams WHERE id=$1', [exam])).rows.length, 0);
    await asUser(1, "UPDATE profiles SET school_grade='5A' WHERE id=$1", [uuid(3)]); checks++;
    await asUser(1, 'UPDATE profiles SET school_id=$1 WHERE id=$2', [schoolA, uuid(10)]);
    await db.exec(schoolMigration);
    await db.exec(setup);
    await db.exec(setup); // Reaplicar setup completo tambem preserva a fotografia original.
    assert.notEqual((await db.query("SELECT to_regprocedure('public.admin_reset_user_password(uuid)') AS fn")).rows[0].fn, null); checks++;
    assert.equal((await db.query("SELECT has_function_privilege('anon', 'public.admin_reset_user_password(uuid)', 'EXECUTE') AS allowed")).rows[0].allowed, false); checks++;
    assert.equal((await db.query("SELECT has_function_privilege('authenticated', 'public.admin_reset_user_password(uuid)', 'EXECUTE') AS allowed")).rows[0].allowed, true); checks++;
    assert.equal((await db.query('SELECT school_id FROM exams WHERE id=$1', [personalExam])).rows[0].school_id, null);
    assert.equal((await db.query('SELECT school_id FROM exams WHERE id=$1', [exam])).rows[0].school_id, schoolA);
    assert.equal((await db.query('SELECT school_id FROM exams WHERE id=$1', [newExam])).rows[0].school_id, schoolB);
    assert.equal((await asUser(3, 'SELECT id FROM exams WHERE id=$1', [personalExam])).rows.length, 0);
    checks++; console.log('OK SQL reaplicacao nao vincula provas pessoais nem desloca acervo antigo');
    await db.exec(removalMigration);
    await db.exec(removalMigration);
    await asUser(6, "UPDATE exams SET review_status='enviada' WHERE id=$1", [reusedExam]);
    const blockedPreview = (await asUser(8, 'SELECT teacher_removal_preview($1) AS preview', [uuid(6)])).rows[0].preview;
    assert.equal(blockedPreview.can_remove, false);
    await denied('remocao bloqueia professor com prova em revisao', 8, 'SELECT deactivate_teacher_profile($1)', [uuid(6)]);
    await asUser(8, "UPDATE exams SET review_status='devolvida' WHERE id=$1", [reusedExam]);
    const allowedPreview = (await asUser(8, 'SELECT teacher_removal_preview($1) AS preview', [uuid(6)])).rows[0].preview;
    assert.equal(allowedPreview.can_remove, true);
    await asUser(8, 'SELECT deactivate_teacher_profile($1)', [uuid(6)]);
    const inactive = (await asUser(6, 'SELECT is_active,school_id,school_grade,disciplines FROM profiles WHERE id=$1', [uuid(6)])).rows[0];
    assert.equal(inactive.is_active, false); assert.equal(inactive.school_id, null); assert.equal(inactive.school_grade, null); assert.deepEqual(inactive.disciplines, []);
    assert.equal((await asUser(6, 'SELECT id FROM exams WHERE user_id=$1', [uuid(6)])).rows.length, 0);
    await denied('professor removido nao cria prova pessoal', 6, 'INSERT INTO exams(user_id) VALUES ($1)', [uuid(6)]);
    await denied('professor removido nao cria questao pessoal', 6, "INSERT INTO question_bank(user_id,title,question) VALUES ($1,'Bloqueada','{}')", [uuid(6)]);
    await denied('professor removido nao envia imagem', 6, "INSERT INTO storage.objects(bucket_id,name) VALUES ('exam-images',$1)", [`${uuid(6)}/blocked.png`]);
    await asUser(6, 'UPDATE profiles SET is_active=TRUE WHERE id=$1', [uuid(6)]);
    assert.equal((await asUser(6, 'SELECT is_active FROM profiles WHERE id=$1', [uuid(6)])).rows[0].is_active, false);
    const returnToken = 'c'.repeat(32);
    await asUser(7, 'INSERT INTO user_invites(email,role,school_id,token) VALUES ($1,$2,$3,$4)', ['test6@example.invalid','teacher',schoolB,returnToken]);
    await asUser(6, 'SELECT accept_user_invite($1)', [returnToken]);
    assert.equal((await asUser(6, 'SELECT is_active,school_id FROM profiles WHERE id=$1', [uuid(6)])).rows[0].is_active, true);
    await asUser(6, 'INSERT INTO exams(user_id) VALUES ($1)', [uuid(6)]);
    checks++; console.log('OK SQL remocao bloqueia todo acesso e novo convite reativa a conta preservada');

    await db.exec(centralImageMigration);
    await db.exec(centralImageMigration);
    await db.exec(decorationMigration);
    await db.exec(decorationMigration);
    assert.deepEqual((await db.query('SELECT decorative_images FROM exams WHERE id=$1', [exam])).rows[0].decorative_images, []);
    checks++; console.log('OK SQL decoracoes pertencem a prova e a migracao e idempotente');
    await db.exec(decorationReviewMigration);
    await db.exec(decorationReviewMigration);
    assert.equal((await db.query('SELECT decorations_need_review FROM exams WHERE id=$1', [exam])).rows[0].decorations_need_review, false);
    checks++; console.log('OK SQL revisao de decoracoes persiste entre sessoes');
    await db.exec(imageOwnerReadMigration);
    await db.exec(imageOwnerReadMigration);
    const ownerReadPolicy = (await db.query(`SELECT qual FROM pg_policies WHERE schemaname='public' AND tablename='image_assets' AND policyname='Imagens centralizadas: leitura autorizada'`)).rows[0]?.qual || '';
    assert(ownerReadPolicy.includes('owner_id') && ownerReadPolicy.includes('auth.uid'));
    checks++; console.log('OK SQL proprietário lê imagem durante INSERT RETURNING');
    const sourceAsset = uuid(401), copiedAsset = uuid(402), assetExam = uuid(403);
    const sourceAssetObject = `${uuid(4)}/bank-${bank}/${sourceAsset}.png`;
    await asUser(4, "INSERT INTO storage.objects(bucket_id,name) VALUES ('exam-images',$1)", [sourceAssetObject]);
    await asUser(4, `INSERT INTO image_assets(id,owner_id,object_name,mime_type,byte_size)
      VALUES ($1,$2,$3,'image/png',100)`, [sourceAsset, uuid(4), sourceAssetObject]);
    await asUser(4, 'UPDATE question_bank SET question=$1 WHERE id=$2', [JSON.stringify({ imageDataUrl: `asset://${sourceAsset}` }), bank]);
    await denied('asset de outro autor exige copia independente', 6,
      'INSERT INTO exams(id,user_id,class_name,questions,total_value) VALUES ($1,$2,$3,$4,$5)',
      [assetExam, uuid(6), '5A', JSON.stringify([{ points: '1,0', imageDataUrl: `asset://${sourceAsset}` }]), '1,0']);

    const copiedAssetObject = `${uuid(6)}/${assetExam}/${copiedAsset}.png`;
    await asUser(6, "INSERT INTO storage.objects(bucket_id,name) VALUES ('exam-images',$1)", [copiedAssetObject]);
    await asUser(6, `INSERT INTO image_assets(id,owner_id,object_name,mime_type,byte_size,source_asset_id)
      VALUES ($1,$2,$3,'image/png',100,$4)`, [copiedAsset, uuid(6), copiedAssetObject, sourceAsset]);
    await asUser(6, 'INSERT INTO exams(id,user_id,class_name,questions,total_value) VALUES ($1,$2,$3,$4,$5)',
      [assetExam, uuid(6), '5A', JSON.stringify([{ points: '1,0', imageDataUrl: `asset://${copiedAsset}` }]), '1,0']);
    await asUser(4, 'UPDATE question_bank SET is_public=false,school_id=NULL WHERE id=$1', [bank]);
    assert.equal((await asUser(8, 'SELECT name FROM storage.objects WHERE name=$1', [copiedAssetObject])).rows.length, 1);
    assert.equal((await asUser(8, 'SELECT name FROM storage.objects WHERE name=$1', [sourceAssetObject])).rows.length, 0);
    checks++; console.log('OK SQL copia de imagem tem arquivo, dono e acesso independentes da origem');
    console.log(`${checks} verificacoes SQL aprovadas em PostgreSQL/PGlite isolado.`);
  } finally { await db.close(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
