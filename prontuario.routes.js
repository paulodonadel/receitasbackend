const express = require('express');
const router = express.Router();
const { protect, authorize } = require('./middlewares/auth.middleware');
const {
  uploadExtrato,
  searchPatients,
  getPatientRecords,
  searchFullText,
  getPatientByCpf,
  getFilters
} = require('./prontuario.controller');

// Prontuário extraído do iClinic — acesso restrito só a admin, por decisão explícita do Dr. Paulo
// (nem 'doctor', que é usado em outras rotas clínicas, entra aqui).
router.use(protect, authorize('admin'));

router.get('/filtros', getFilters);
router.get('/pacientes', searchPatients);
router.get('/pacientes/cpf/:cpf', getPatientByCpf);
router.get('/pacientes/:patientId', getPatientRecords);
router.get('/busca', searchFullText);
router.post('/atualizar', uploadExtrato);

module.exports = router;
