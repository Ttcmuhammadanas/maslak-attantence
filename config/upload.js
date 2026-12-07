const multer = require('multer');

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 1 * 1024 * 1024 } // 1 MB limit
});

const admUploads = upload.fields([
  { name: 'photo', maxCount: 1 },
  { name: 'aadhaar_doc', maxCount: 1 }
]);

const brandingUpload = upload.fields([
  { name: 'print_header', maxCount: 1 },
  { name: 'print_footer', maxCount: 1 }
]);

const idBrandingUpload = upload.fields([
  { name: 'id_card_header', maxCount: 1 },
  { name: 'id_card_footer', maxCount: 1 }
]);

function getBrandingUrls() {
  return { headerUrl: '', footerUrl: '' };
}

function getIdBrandingUrls() {
  return { headerUrl: '', footerUrl: '' };
}

module.exports = {
  uploadDir: '',
  admUploads,
  brandingUpload,
  idBrandingUpload,
  getBrandingUrls,
  getIdBrandingUrls
};
