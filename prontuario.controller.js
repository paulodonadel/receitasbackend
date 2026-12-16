const fs = require('fs');
const os = require('os');
const path = require('path');
const multer = require('multer');
const AdmZip = require('adm-zip');
const prontuarioDb = require('./services/prontuarioDb.service');

// multer grava direto em disco (streaming) em vez de memoryStorage: os extratos reais do
// iClinic passam de 200MB, e segurar o arquivo inteiro num Buffer na RAM (ainda mais com uma
// segunda cópia via writeFileSync) estourava a memória do processo e derrubava o serviço
// inteiro no Render (visto em produção em 2026-12-15 — reinício silencioso, sem erro no log).
const makeUpload = (destDir) => multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, destDir),
    filename: (req, file, cb) => cb(null, path.basename(file.originalname))
  }),
  limits: { fileSize: 500 * 1024 * 1024, files: 5 }
});

exports.uploadExtrato = [
  (req, res, next) => {
    req.prontuarioTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prontuario-extrato-'));
    makeUpload(req.prontuarioTmpDir).array('files', 5)(req, res, (error) => {
      if (!error) return next();
      const message = error.code === 'LIMIT_FILE_SIZE'
        ? 'Arquivo muito grande (máximo 500MB por arquivo)'
        : error.message || 'Erro ao receber o extrato';
      fs.rmSync(req.prontuarioTmpDir, { recursive: true, force: true });
      res.status(400).json({ success: false, error: message });
    });
  },
  async (req, res) => {
    const tmpDir = req.prontuarioTmpDir;
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return res.status(400).json({ success: false, error: 'Nenhum arquivo enviado' });
    }

    try {
      for (const file of files) {
        if (file.path.toLowerCase().endsWith('.zip')) {
          const zip = new AdmZip(file.path);
          zip.extractAllTo(tmpDir, true);
          fs.unlinkSync(file.path);
        }
      }

      const result = await prontuarioDb.mergeFromCsvFolder(tmpDir);
      return res.json({ success: true, ...result });
    } catch (error) {
      console.error('❌ Erro ao atualizar prontuário:', error);
      return res.status(400).json({ success: false, error: error.message || 'Erro ao processar o extrato' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
];

exports.searchPatients = async (req, res) => {
  try {
    const {
      q = '', page = '1', perPage = '50',
      date_from: dateFrom = '', date_to: dateTo = '', healthinsurance: healthInsurance = ''
    } = req.query;
    const physicianIds = [].concat(req.query.physician || []).filter(Boolean);
    const result = prontuarioDb.searchPatients(q, parseInt(page, 10) || 1, parseInt(perPage, 10) || 50, {
      physicianIds,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      healthInsurance: healthInsurance || undefined
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('❌ Erro ao buscar pacientes do prontuário:', error);
    return res.status(500).json({ success: false, error: 'Erro ao buscar pacientes' });
  }
};

exports.getFilters = async (req, res) => {
  try {
    return res.json({
      success: true,
      physicians: prontuarioDb.listPhysicians(),
      healthInsurances: prontuarioDb.listHealthInsurances()
    });
  } catch (error) {
    console.error('❌ Erro ao buscar filtros do prontuário:', error);
    return res.status(500).json({ success: false, error: 'Erro ao buscar filtros' });
  }
};

exports.getPatientRecords = async (req, res) => {
  try {
    const data = prontuarioDb.getPatientRecords(req.params.patientId);
    if (!data) {
      return res.status(404).json({ success: false, error: 'Paciente não encontrado no prontuário' });
    }
    return res.json({ success: true, ...data });
  } catch (error) {
    console.error('❌ Erro ao buscar prontuário do paciente:', error);
    return res.status(500).json({ success: false, error: 'Erro ao buscar prontuário' });
  }
};

exports.searchFullText = async (req, res) => {
  try {
    const { q = '', date_from: dateFrom = '', date_to: dateTo = '', page = '1' } = req.query;
    const physicianIds = [].concat(req.query.physician || []).filter(Boolean);
    const result = prontuarioDb.searchFullText(q, {
      physicianIds,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      page: parseInt(page, 10) || 1
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('❌ Erro na busca em texto do prontuário:', error);
    return res.status(500).json({ success: false, error: error.message || 'Erro na busca' });
  }
};

exports.getPatientByCpf = async (req, res) => {
  try {
    const patient = prontuarioDb.getPatientByCpf(req.params.cpf);
    if (!patient) {
      return res.status(404).json({ success: false, error: 'Paciente não encontrado no prontuário' });
    }
    return res.json({ success: true, patient });
  } catch (error) {
    console.error('❌ Erro ao buscar paciente por CPF no prontuário:', error);
    return res.status(500).json({ success: false, error: 'Erro ao buscar paciente' });
  }
};
