const fs = require('fs');
const os = require('os');
const path = require('path');
const multer = require('multer');
const AdmZip = require('adm-zip');
const prontuarioDb = require('./services/prontuarioDb.service');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 500 * 1024 * 1024, files: 5 }
});

exports.uploadExtrato = [
  (req, res, next) => {
    upload.array('files', 5)(req, res, (error) => {
      if (!error) return next();
      const message = error.code === 'LIMIT_FILE_SIZE'
        ? 'Arquivo muito grande (máximo 500MB por arquivo)'
        : error.message || 'Erro ao receber o extrato';
      res.status(400).json({ success: false, error: message });
    });
  },
  async (req, res) => {
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) {
      return res.status(400).json({ success: false, error: 'Nenhum arquivo enviado' });
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prontuario-extrato-'));
    try {
      for (const file of files) {
        const destPath = path.join(tmpDir, path.basename(file.originalname));
        fs.writeFileSync(destPath, file.buffer);
        if (destPath.toLowerCase().endsWith('.zip')) {
          const zip = new AdmZip(destPath);
          zip.extractAllTo(tmpDir, true);
          fs.unlinkSync(destPath);
        }
      }

      const result = prontuarioDb.mergeFromCsvFolder(tmpDir);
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
    const { q = '', page = '1' } = req.query;
    const result = prontuarioDb.searchPatients(q, parseInt(page, 10) || 1);
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('❌ Erro ao buscar pacientes do prontuário:', error);
    return res.status(500).json({ success: false, error: 'Erro ao buscar pacientes' });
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
    const { q = '', physician = '', date_from: dateFrom = '', date_to: dateTo = '', page = '1' } = req.query;
    const result = prontuarioDb.searchFullText(q, {
      physicianId: physician || undefined,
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
