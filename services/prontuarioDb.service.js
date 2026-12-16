// Acesso ao banco local extraído do iClinic (patients/records/FTS5).
// Porta a lógica de C:\Users\paulo\Desktop\Claude Code\iclinic-viewer\ (setup_db.py / merge_db.py / app.py)
// pro backend Node. Mesma regra de localização de arquivo usada pra UPLOADS_DIR (index.js, chat.controller.js).
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { parse } = require('csv-parse');

const resolveUploadsBaseDir = () => {
  // Mesma regra do chat.controller.js: se UPLOADS_DIR está configurado (disco persistente),
  // ele manda sempre, mesmo que a pasta ainda não exista — nunca cair pra uma pasta efêmera
  // dentro do código só porque ela já existe (foi isso que causou anexos de chat sumindo
  // depois de deploys; o prontuário usa o mesmo disco, não pode repetir o mesmo problema).
  const configuredDir = process.env.UPLOADS_DIR;
  if (configuredDir) {
    if (!fs.existsSync(configuredDir)) fs.mkdirSync(configuredDir, { recursive: true });
    return configuredDir;
  }

  const fallbacks = [
    path.join(__dirname, '..', '..', 'uploads'),
    path.join(__dirname, '..', 'uploads')
  ];
  for (const dir of fallbacks) {
    if (fs.existsSync(dir)) return dir;
  }
  return fallbacks[0];
};

const resolveDbPath = () => {
  if (process.env.PRONTUARIO_DB_PATH) return process.env.PRONTUARIO_DB_PATH;
  return path.join(resolveUploadsBaseDir(), '..', 'iclinic.db');
};

let dbInstance = null;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS patients (
    pk          INTEGER PRIMARY KEY,
    patient_id  TEXT,
    name        TEXT NOT NULL,
    birthdate   TEXT,
    gender      TEXT,
    cpf         TEXT,
    mobile_phone TEXT,
    home_phone  TEXT,
    email       TEXT,
    city        TEXT,
    state       TEXT,
    observation TEXT,
    summary     TEXT,
    healthinsurance TEXT,
    active      INTEGER DEFAULT 1,
    date_added  TEXT
  );

  CREATE TABLE IF NOT EXISTS records (
    pk            INTEGER PRIMARY KEY,
    patient_id    TEXT NOT NULL,
    patient_name  TEXT,
    physician_id  TEXT,
    physician_name TEXT,
    date          TEXT,
    start_time    TEXT,
    end_time      TEXT,
    content_text  TEXT,
    blocks_json   TEXT,
    healthinsurance TEXT,
    date_added    TEXT,
    updated_at    TEXT
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
    patient_name,
    physician_name,
    content_text,
    content='records',
    content_rowid='pk'
  );

  CREATE TABLE IF NOT EXISTS physicians (
    id   TEXT PRIMARY KEY,
    name TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_pat_name ON patients(name COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_pat_cpf  ON patients(cpf);
  CREATE INDEX IF NOT EXISTS idx_pat_patient_id ON patients(patient_id);
  CREATE INDEX IF NOT EXISTS idx_rec_pat  ON records(patient_id);
  CREATE INDEX IF NOT EXISTS idx_rec_phy  ON records(physician_id);
  CREATE INDEX IF NOT EXISTS idx_rec_date ON records(date DESC);
  CREATE INDEX IF NOT EXISTS idx_rec_phy_date ON records(physician_id, date);
`;

function getDb() {
  if (dbInstance) return dbInstance;

  const dbPath = resolveDbPath();
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  dbInstance = new Database(dbPath);
  dbInstance.pragma('journal_mode = WAL');
  dbInstance.pragma('synchronous = NORMAL');
  dbInstance.exec(SCHEMA_SQL);
  return dbInstance;
}

function stripHtml(text) {
  if (!text) return '';
  let t = Array.isArray(text) ? text.join(' ') : String(text);
  t = t.replace(/<br\s*\/?>/gi, '\n');
  t = t.replace(/<\/p>|<\/div>|<\/li>|<\/h\d>/gi, '\n');
  t = t.replace(/<[^>]+>/g, ' ');
  t = t.replace(/\n{3,}/g, '\n\n');
  t = t.replace(/[ \t]{2,}/g, ' ');
  return t.trim();
}

function parsePack(value, prefix = 'json::') {
  if (!value || !value.startsWith(prefix)) return null;
  try {
    return JSON.parse(value.slice(prefix.length));
  } catch {
    return null;
  }
}

function onlyDigits(value) {
  return (value || '').replace(/\D/g, '');
}

function fmtDate(s) {
  if (!s) return '';
  const d = String(s).slice(0, 10);
  const m = d.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : s;
}

function calcAge(birthdateIso) {
  const m = String(birthdateIso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const birth = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (Number.isNaN(birth.getTime())) return null;
  const today = new Date();
  let age = today.getUTCFullYear() - birth.getUTCFullYear();
  const beforeBirthdayThisYear =
    today.getUTCMonth() < birth.getUTCMonth() ||
    (today.getUTCMonth() === birth.getUTCMonth() && today.getUTCDate() < birth.getUTCDate());
  if (beforeBirthdayThisYear) age -= 1;
  return age >= 0 ? age : null;
}

function genderLabel(gender) {
  return gender === 'f' ? 'Feminino' : gender === 'm' ? 'Masculino' : '';
}

function calcDurationMinutes(startTime, endTime) {
  if (!startTime || !endTime) return null;
  const [sh, sm] = startTime.slice(0, 5).split(':').map(Number);
  const [eh, em] = endTime.slice(0, 5).split(':').map(Number);
  if ([sh, sm, eh, em].some((n) => Number.isNaN(n))) return null;
  const mins = (eh * 60 + em) - (sh * 60 + sm);
  return mins > 0 ? mins : null;
}

// Blocos estruturados da evolução (ex: "Anamnese", "Exame Físico", "Conduta") — o
// `blocks_json` já guarda isso desde o merge, mas só era usado pra montar o `content_text`
// achatado. Expor o título de cada bloco é o que falta pra exibição profissional.
function parseBlocks(blocksJson) {
  let blocks = [];
  try {
    blocks = JSON.parse(blocksJson || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(blocks)) return [];
  return blocks
    .slice()
    .sort((a, b) => (a.ordering || 0) - (b.ordering || 0))
    .map((b) => ({ title: b.tab || b.name || 'Consulta', value: stripHtml(b.value) }))
    .filter((b) => b.value);
}

// ---- listas auxiliares pros filtros de busca ----

function listPhysicians() {
  const db = getDb();
  return db.prepare('SELECT id, name FROM physicians WHERE name != \'\' ORDER BY name COLLATE NOCASE').all();
}

function listHealthInsurances() {
  const db = getDb();
  return db.prepare(`
    SELECT DISTINCT healthinsurance AS name FROM patients
    WHERE healthinsurance != '' ORDER BY healthinsurance COLLATE NOCASE LIMIT 300
  `).all().map((r) => r.name);
}

// ---- busca de pacientes ----

function searchPatients(q = '', page = 1, perPage = 25, filters = {}) {
  const db = getDb();
  const offset = (Math.max(1, page) - 1) * perPage;
  const { physicianIds, dateFrom, dateTo, healthInsurance } = filters;
  const where = ['active = 1'];
  const params = [];

  const term = (q || '').trim();
  if (term) {
    const digits = onlyDigits(term);
    where.push('(name LIKE ? OR cpf LIKE ? OR CAST(patient_id AS TEXT) LIKE ?)');
    const like = `%${term}%`;
    params.push(like, digits ? `%${digits}%` : like, like);
  }

  if (healthInsurance) {
    where.push('healthinsurance = ?');
    params.push(healthInsurance);
  }

  // Profissional e/ou período filtram por quem teve ALGUMA consulta batendo o critério.
  // IMPORTANTE: isso tem que ser um IN (subquery NÃO correlacionada), nunca um EXISTS
  // correlacionado por paciente -- a primeira versão rodava a subquery uma vez PRA CADA um
  // dos ~31 mil pacientes, e como better-sqlite3 é síncrono isso travou o processo Node
  // inteiro (não só essa requisição; TODO o backend, inclusive login de paciente, ficou sem
  // responder por mais de 1 minuto em produção -- incidente real em 2026-12-16). A versão IN
  // roda a busca em `records` uma única vez (usa índice physician_id+date) e só depois
  // cruza o resultado com `patients`.
  const hasPhysicianFilter = Array.isArray(physicianIds) && physicianIds.length > 0;
  if (hasPhysicianFilter || dateFrom || dateTo) {
    const recConds = [];
    if (hasPhysicianFilter) {
      recConds.push(`physician_id IN (${physicianIds.map(() => '?').join(',')})`);
      params.push(...physicianIds);
    }
    if (dateFrom) { recConds.push('date >= ?'); params.push(dateFrom); }
    if (dateTo) { recConds.push('date <= ?'); params.push(dateTo); }
    where.push(`patient_id IN (SELECT DISTINCT patient_id FROM records WHERE ${recConds.join(' AND ')})`);
  }

  const whereSql = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS c FROM patients WHERE ${whereSql}`).get(...params).c;

  const rows = db.prepare(`
    SELECT pk, patient_id, name, birthdate, gender, cpf, mobile_phone, healthinsurance, active,
           (SELECT MAX(date) FROM records WHERE patient_id = patients.patient_id) AS last_visit,
           (SELECT COUNT(*) FROM records WHERE patient_id = patients.patient_id) AS visit_count
    FROM patients
    WHERE ${whereSql}
    ORDER BY name COLLATE NOCASE
    LIMIT ? OFFSET ?
  `).all(...params, perPage, offset);

  // Profissionais vinculados a cada paciente da página atual -- consulta limitada aos
  // patient_id já retornados (no máximo `perPage`), nunca à tabela inteira, pra não repetir
  // o padrão que causou o incidente documentado acima.
  const pagePatientIds = rows.map((r) => r.patient_id).filter(Boolean);
  let physiciansByPatient = {};
  if (pagePatientIds.length) {
    const placeholders = pagePatientIds.map(() => '?').join(',');
    const physRows = db.prepare(`
      SELECT patient_id, GROUP_CONCAT(DISTINCT physician_name) AS names
      FROM records
      WHERE patient_id IN (${placeholders}) AND physician_name != ''
      GROUP BY patient_id
    `).all(...pagePatientIds);
    physiciansByPatient = Object.fromEntries(
      physRows.map((r) => [r.patient_id, (r.names || '').split(',').map((n) => n.trim()).filter(Boolean)])
    );
  }

  return {
    patients: rows.map((r) => ({
      pk: r.pk,
      patientId: r.patient_id,
      name: r.name,
      birthdate: fmtDate(r.birthdate),
      age: calcAge(r.birthdate),
      gender: r.gender,
      cpf: r.cpf || '',
      mobilePhone: r.mobile_phone || '',
      healthInsurance: r.healthinsurance || '',
      active: !!r.active,
      lastVisit: r.last_visit ? fmtDate(r.last_visit) : '',
      visitCount: r.visit_count || 0,
      physicians: physiciansByPatient[r.patient_id] || []
    })),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / perPage))
  };
}

function getPatientByCpf(cpf) {
  const digits = onlyDigits(cpf);
  if (!digits) return null;
  const db = getDb();
  return db.prepare('SELECT * FROM patients WHERE cpf = ? LIMIT 1').get(digits) || null;
}

function getPatientRecords(patientId) {
  const db = getDb();
  const patient = db.prepare('SELECT * FROM patients WHERE patient_id = ?').get(patientId);
  if (!patient) return null;

  const records = db.prepare(`
    SELECT pk, date, start_time, end_time, physician_name, healthinsurance, content_text, blocks_json
    FROM records WHERE patient_id = ?
    ORDER BY date DESC, start_time DESC
  `).all(patientId).map((r) => {
    const blocks = parseBlocks(r.blocks_json);
    return {
      pk: r.pk,
      date: fmtDate(r.date),
      dateRaw: r.date || '',
      startTime: (r.start_time || '').slice(0, 5),
      durationMinutes: calcDurationMinutes(r.start_time, r.end_time),
      physicianName: r.physician_name || '',
      healthInsurance: r.healthinsurance || '',
      contentText: r.content_text || '',
      blocks
    };
  });

  return {
    patient: {
      patientId: patient.patient_id,
      name: patient.name,
      birthdate: fmtDate(patient.birthdate),
      birthdateRaw: patient.birthdate || '',
      age: calcAge(patient.birthdate),
      gender: patient.gender,
      genderLabel: genderLabel(patient.gender),
      cpf: patient.cpf,
      mobilePhone: patient.mobile_phone,
      homePhone: patient.home_phone,
      email: patient.email,
      city: patient.city,
      state: patient.state,
      healthInsurance: patient.healthinsurance,
      active: !!patient.active,
      dateAdded: fmtDate(patient.date_added),
      observation: patient.observation,
      summary: patient.summary,
      visitCount: records.length,
      firstVisit: records.length ? fmtDate(records[records.length - 1].dateRaw) : '',
      lastVisit: records.length ? fmtDate(records[0].dateRaw) : ''
    },
    records
  };
}

// ---- busca em texto livre (porta parse_boolean_search + highlight de app.py) ----

function parseBooleanSearch(query) {
  const tokens = [];
  const re = /\b(NÃO|NAO)\b|\b(E|OU)\b|(\S+)/gi;
  let m;
  while ((m = re.exec(query.trim())) !== null) {
    if (m[1]) tokens.push({ kind: 'NOT' });
    else if (m[2]) tokens.push({ kind: 'OP', val: m[2].toUpperCase() });
    else tokens.push({ kind: 'TERM', val: m[3] });
  }

  const include = [];
  const exclude = [];
  const or = [];
  let pendingOp = 'AND';
  let pendingNot = false;

  for (const t of tokens) {
    if (t.kind === 'NOT') {
      pendingNot = true;
    } else if (t.kind === 'OP') {
      pendingOp = t.val === 'OU' ? 'OR' : 'AND';
    } else {
      let ftsTerm;
      if (t.val.endsWith('*') && t.val.length > 1) {
        const stem = t.val.slice(0, -1).replace(/"/g, '""');
        ftsTerm = `"${stem}"*`;
      } else {
        ftsTerm = `"${t.val.replace(/"/g, '""')}"`;
      }
      if (pendingNot) {
        exclude.push(ftsTerm);
        pendingNot = false;
        pendingOp = 'AND';
      } else if (pendingOp === 'OR') {
        or.push(ftsTerm);
      } else {
        include.push(ftsTerm);
      }
    }
  }

  let includeFts = '';
  if (or.length) includeFts = [...include, ...or].join(' OR ');
  else if (include.length) includeFts = include.join(' ');

  return { includeFts, excludeList: exclude };
}

function highlight(text, query) {
  if (!text || !query) return text;
  const words = query.match(/\b(?!AND\b|OR\b|NOT\b|NÃO\b|NAO\b|E\b|OU\b)[^\s"()]+/gi) || [];
  let out = text;
  for (const word of words) {
    if (word.length < 2) continue;
    let pattern;
    if (word.endsWith('*') && word.length > 2) {
      pattern = escapeRegex(word.slice(0, -1)) + '\\S*';
    } else {
      pattern = escapeRegex(word);
    }
    out = out.replace(new RegExp(`(${pattern})`, 'gi'), '<mark>$1</mark>');
  }
  return out;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function searchFullText(query, { physicianIds, dateFrom, dateTo, page = 1, perPage = 20 } = {}) {
  const db = getDb();
  const offset = (Math.max(1, page) - 1) * perPage;
  const { includeFts, excludeList } = parseBooleanSearch(query || '');

  if (!includeFts && excludeList.length === 0) {
    return { results: [], total: 0, page: 1, pages: 0 };
  }

  const conditions = [];
  const params = [];

  if (includeFts) {
    conditions.push('r.pk IN (SELECT rowid FROM records_fts WHERE records_fts MATCH ?)');
    params.push(includeFts);
  }
  for (const exc of excludeList) {
    conditions.push('r.pk NOT IN (SELECT rowid FROM records_fts WHERE records_fts MATCH ?)');
    params.push(exc);
  }
  if (Array.isArray(physicianIds) && physicianIds.length) {
    conditions.push(`r.physician_id IN (${physicianIds.map(() => '?').join(',')})`);
    params.push(...physicianIds);
  }
  if (dateFrom) {
    conditions.push('r.date >= ?');
    params.push(dateFrom);
  }
  if (dateTo) {
    conditions.push('r.date <= ?');
    params.push(dateTo);
  }

  const whereSql = conditions.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS c FROM records r WHERE ${whereSql}`).get(...params).c;

  const rows = db.prepare(`
    SELECT r.pk, r.patient_id, r.patient_name, r.physician_name, r.date, r.content_text
    FROM records r WHERE ${whereSql}
    ORDER BY r.date DESC
    LIMIT ? OFFSET ?
  `).all(...params, perPage, offset);

  const results = rows.map((r) => ({
    pk: r.pk,
    patientId: r.patient_id,
    patientName: r.patient_name,
    physicianName: r.physician_name,
    date: fmtDate(r.date),
    snippet: highlight((r.content_text || '').slice(0, 400), query)
  }));

  return { results, total, page, pages: Math.max(1, Math.ceil(total / perPage)) };
}

// ---- merge incremental (porta merge_db.py / setup_db.py) ----

function findCsv(dir, suffix) {
  const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(suffix.toLowerCase()));
  if (!files.length) throw new Error(`Nenhum arquivo "*${suffix}" encontrado no extrato enviado`);
  files.sort();
  return path.join(dir, files[files.length - 1]);
}

// Processa o CSV em streaming (nunca carrega o arquivo inteiro, nem o array de linhas
// inteiro, na memória) — os extratos reais do iClinic passam de 200MB e derrubavam o
// processo por estouro de RAM (multer memoryStorage + csv-parse/sync antigos).
function streamCsvInBatches(filePath, onBatch, batchSize = 500) {
  return new Promise((resolve, reject) => {
    const parser = fs
      .createReadStream(filePath)
      .pipe(parse({ columns: true, skip_empty_lines: true, relax_column_count: true }));

    let batch = [];
    let failed = false;

    parser.on('data', (row) => {
      batch.push(row);
      if (batch.length >= batchSize) {
        parser.pause();
        Promise.resolve()
          .then(() => onBatch(batch))
          .then(() => {
            batch = [];
            parser.resume();
          })
          .catch((err) => {
            failed = true;
            parser.destroy(err);
          });
      }
    });
    parser.on('end', () => {
      if (failed) return;
      Promise.resolve()
        .then(() => (batch.length ? onBatch(batch) : null))
        .then(resolve)
        .catch(reject);
    });
    parser.on('error', (err) => {
      if (!failed) reject(err);
    });
  });
}

async function mergeFromCsvFolder(dir) {
  const db = getDb();
  const patsBefore = db.prepare('SELECT COUNT(*) AS c FROM patients').get().c;
  const recsBefore = db.prepare('SELECT COUNT(*) AS c FROM records').get().c;

  const patientFile = findCsv(dir, '-patient.csv');
  const recordFile = findCsv(dir, '-event_record.csv');

  const insertPatient = db.prepare(`
    INSERT OR REPLACE INTO patients
    (pk, patient_id, name, birthdate, gender, cpf, mobile_phone, home_phone, email, city, state,
     observation, summary, healthinsurance, active, date_added)
    VALUES (@pk, @patient_id, @name, @birthdate, @gender, @cpf, @mobile_phone, @home_phone, @email,
            @city, @state, @observation, @summary, @healthinsurance, @active, @date_added)
  `);

  const insertRecord = db.prepare(`
    INSERT OR REPLACE INTO records
    (pk, patient_id, patient_name, physician_id, physician_name, date, start_time, end_time,
     content_text, blocks_json, healthinsurance, date_added, updated_at)
    VALUES (@pk, @patient_id, @patient_name, @physician_id, @physician_name, @date, @start_time,
            @end_time, @content_text, @blocks_json, @healthinsurance, @date_added, @updated_at)
  `);

  const insertPatientBatch = db.transaction((rows) => {
    for (const row of rows) {
      let summary = '';
      const sp = parsePack(row.summary_pack);
      if (Array.isArray(sp)) summary = sp.map((i) => i.summary).filter(Boolean).join('\n');

      let hi = '';
      const hiPack = parsePack(row.healthinsurance_pack);
      if (Array.isArray(hiPack)) hi = hiPack.map((i) => i.name).filter(Boolean).join(', ');
      else if (hiPack && typeof hiPack === 'object') hi = hiPack.name || '';

      insertPatient.run({
        pk: row.pk,
        patient_id: row.patient_id || '',
        name: row.name || '',
        birthdate: row.birthdate || '',
        gender: row.gender || '',
        cpf: onlyDigits(row.cpf),
        mobile_phone: row.mobile_phone || '',
        home_phone: row.home_phone || '',
        email: row.email || '',
        city: row.city || '',
        state: row.state || '',
        observation: row.observation || '',
        summary,
        healthinsurance: hi,
        active: row.active === 'True' || row.active === undefined ? 1 : 0,
        date_added: row.date_added || ''
      });
    }
  });

  const insertRecordBatch = db.transaction((rows) => {
    for (const row of rows) {
      let contentText = '';
      let blocksJson = '[]';
      const ep = parsePack(row.eventblock_pack);
      if (ep && typeof ep === 'object') {
        const blocks = ep.block || [];
        blocksJson = JSON.stringify(blocks);
        contentText = blocks.map((b) => stripHtml(b.value)).filter(Boolean).join('\n');
      }

      let hi = '';
      const hiPack = parsePack(row.healthinsurance_pack);
      if (hiPack && typeof hiPack === 'object' && !Array.isArray(hiPack)) hi = hiPack.name || '';
      else if (Array.isArray(hiPack) && hiPack.length) hi = hiPack[0].name || '';

      insertRecord.run({
        pk: row.pk,
        patient_id: row.patient_id || '',
        patient_name: row.patient_name || '',
        physician_id: row.physician_id || '',
        physician_name: row.physician_name || '',
        date: row.date || '',
        start_time: row.start_time || '',
        end_time: row.end_time || '',
        content_text: contentText,
        blocks_json: blocksJson,
        healthinsurance: hi,
        date_added: row.date_added || '',
        updated_at: row.updated_at || ''
      });
    }
  });

  await streamCsvInBatches(patientFile, (rows) => insertPatientBatch(rows));
  await streamCsvInBatches(recordFile, (rows) => insertRecordBatch(rows));

  db.prepare(`
    INSERT OR IGNORE INTO physicians
    SELECT DISTINCT physician_id, physician_name FROM records
    WHERE physician_name != '' AND physician_id != ''
  `).run();

  // Reconstrói o índice de busca em texto (igual ao merge_db.py original)
  db.prepare("INSERT INTO records_fts(records_fts) VALUES('rebuild')").run();

  const patsAfter = db.prepare('SELECT COUNT(*) AS c FROM patients').get().c;
  const recsAfter = db.prepare('SELECT COUNT(*) AS c FROM records').get().c;

  return {
    patients: { before: patsBefore, after: patsAfter, new: patsAfter - patsBefore },
    records: { before: recsBefore, after: recsAfter, new: recsAfter - recsBefore }
  };
}

module.exports = {
  resolveDbPath,
  searchPatients,
  getPatientByCpf,
  getPatientRecords,
  searchFullText,
  mergeFromCsvFolder,
  listPhysicians,
  listHealthInsurances
};
