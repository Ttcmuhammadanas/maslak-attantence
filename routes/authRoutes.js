const express = require('express');
const router = express.Router();
const { getSheet } = require('../config/sheets');
const { requireAuth, verifyPassword } = require('../middleware/auth');
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

// Render Environment Variables (Local-ൽ localhost ഉപയോഗിക്കും)
const rpID = process.env.RP_ID || 'localhost';
const origin = process.env.ORIGIN || `http://${rpID}:3000`;

// യൂസർ സെഷൻ സെറ്റ് ചെയ്യാനുള്ള സഹായ ഫംഗ്ഷൻ (സാധാരണ ലോഗിനും ബയോമെട്രിക്കിനും ഒരേപോലെ ഉപയോഗിക്കാൻ)
function setUserSession(req, matchedUser) {
  req.session.user = {
    id: matchedUser.get('id'),
    name: matchedUser.get('name') || matchedUser.get('username'),
    username: matchedUser.get('username'),
    phone: matchedUser.get('phone') || '',
    can_attendance: parseInt(matchedUser.get('can_attendance') || 0),
    can_manage: parseInt(matchedUser.get('can_manage') || 0),
    can_attendanceveiw: parseInt(matchedUser.get('can_attendanceveiw') || 0),
    can_studet: parseInt(matchedUser.get('can_studet') || 0),
    can_admission: parseInt(matchedUser.get('can_admission') || 0),
    can_studio: parseInt(matchedUser.get('can_studio') || 0),
    role: String(matchedUser.get('role') || 'sub_admin').trim(),
    allowed_batch: String(matchedUser.get('allowed_batch') || 'all').trim(),
    allowed_subject: String(matchedUser.get('allowed_subject') || 'all').trim(),
    can_update: matchedUser.get('can_update') !== undefined && matchedUser.get('can_update') !== ''
      ? parseInt(matchedUser.get('can_update'))
      : 1
  };
}

router.get('/', (req, res) => res.redirect('/login'));

router.get('/dashboard', requireAuth, async (req, res) => {
  try {
    const studentSheet = await getSheet('students');
    const subjectSheet = await getSheet('subjects');
    const attSheet = await getSheet('attendance');

    const [studentRows, subjectRows, attRows] = await Promise.all([
      studentSheet.getRows(),
      subjectSheet.getRows(),
      attSheet.getRows()
    ]);

    const totalStudents = studentRows.filter(r => (r.get('status') || '').trim().toLowerCase() === 'active').length;
    const totalSubjects = subjectRows.filter(r => (r.get('name') || '').trim() !== '').length;

    const conductedSessions = new Set();
    attRows.forEach(r => {
      const d = String(r.get('date') || '').trim();
      const b = String(r.get('batch_id') || '').trim();
      const s = String(r.get('subject_id') || '').trim();
      if (d && s) conductedSessions.add(`${d}_${b}_${s}`);
    });
    const totalClassesConducted = conductedSessions.size;

    res.render('dashboard', { totalStudents, totalSubjects, totalClassesConducted });
  } catch (err) {
    res.status(500).send("Database Error: " + err.message);
  }
});

router.get('/login', (req, res) => {
  if (req.session && req.session.user) return res.redirect('/dashboard');
  res.render('login', { error: null });
});

router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    const sheet = await getSheet('users');
    const rows = await sheet.getRows();

    const matchedUser = rows.find(r => String(r.get('username')).trim() === String(username).trim());

    if (matchedUser && await verifyPassword(password, matchedUser.get('password'))) {
      setUserSession(req, matchedUser);
      res.redirect('/dashboard');
    } else {
      res.render('login', { error: 'Invalid username or password!' });
    }
  } catch (err) {
    res.status(500).render('login', { error: 'Server Error: ' + err.message });
  }
});

// ==========================================
// BIOMETRIC (WEBAUTHN) ROUTES
// ==========================================

// 1. ഫിംഗർപ്രിന്റ് Register ചെയ്യാനുള്ള Option (Dashboard-ൽ നിന്ന് വിളിക്കുന്നത്)
router.post('/biometric/register-options', requireAuth, async (req, res) => {
  try {
    const username = req.session.user.username;
    const options = await generateRegistrationOptions({
      rpName: 'Attendance System',
      rpID,
      userName: username,
      attestationType: 'none',
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
      },
    });

    req.session.currentChallenge = options.challenge;
    res.json(options);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. ഫിംഗർപ്രിന്റ് വെരിഫൈ ചെയ്ത് Google Sheet-ൽ സേവ് ചെയ്യുന്നു
router.post('/biometric/register-verify', requireAuth, async (req, res) => {
  const username = req.session.user.username;
  const expectedChallenge = req.session.currentChallenge;

  try {
    const verification = await verifyRegistrationResponse({
      response: req.body.credential,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
    });

    if (verification.verified && verification.registrationInfo) {
      const { credential } = verification.registrationInfo;
      const bioData = JSON.stringify({
        id: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64'),
        counter: credential.counter,
      });

      // Google Sheet-ൽ യൂസറെ കണ്ടെത്തി biometric_data കോളത്തിൽ സേവ് ചെയ്യുന്നു
      const sheet = await getSheet('users');
      const rows = await sheet.getRows();
      const matchedUser = rows.find(r => String(r.get('username')).trim() === String(username).trim());

      if (matchedUser) {
        matchedUser.set('biometric_data', bioData);
        await matchedUser.save();
        return res.json({ verified: true });
      }
      return res.status(404).json({ verified: false, error: 'User not found in sheet' });
    }
    res.status(400).json({ verified: false, error: 'Verification failed' });
  } catch (error) {
    res.status(400).json({ verified: false, error: error.message });
  }
});

// 3. ലോഗിൻ ചെയ്യാനുള്ള Option (Login പേജിൽ നിന്ന് വിളിക്കുന്നത്)
router.post('/biometric/login-options', async (req, res) => {
  const { username } = req.body;
  try {
    const sheet = await getSheet('users');
    const rows = await sheet.getRows();
    const matchedUser = rows.find(r => String(r.get('username')).trim() === String(username).trim());

    if (!matchedUser) {
      return res.status(404).json({ error: 'Username not found!' });
    }

    const rawBio = matchedUser.get('biometric_data');
    if (!rawBio) {
      return res.status(404).json({ error: 'Biometric not registered for this user! Login with password first and enable it.' });
    }

    const userCred = JSON.parse(rawBio);
    const options = await generateAuthenticationOptions({
      rpID,
      allowCredentials: [{ id: userCred.id }],
      userVerification: 'required',
    });

    req.session.currentChallenge = options.challenge;
    req.session.loggingUser = username;
    res.json(options);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. ലോഗിൻ ഫിംഗർപ്രിന്റ് പരിശോധിച്ച് Dashboard-ലേക്ക് കയറ്റുന്നു
router.post('/biometric/login-verify', async (req, res) => {
  const username = req.session.loggingUser;
  const expectedChallenge = req.session.currentChallenge;

  if (!username) return res.status(400).json({ error: 'Session expired. Try again.' });

  try {
    const sheet = await getSheet('users');
    const rows = await sheet.getRows();
    const matchedUser = rows.find(r => String(r.get('username')).trim() === String(username).trim());

    if (!matchedUser || !matchedUser.get('biometric_data')) {
      return res.status(400).json({ error: 'User biometric data not found' });
    }

    const userCred = JSON.parse(matchedUser.get('biometric_data'));

    const verification = await verifyAuthenticationResponse({
      response: req.body,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: userCred.id,
        publicKey: new Uint8Array(Buffer.from(userCred.publicKey, 'base64')),
        counter: userCred.counter,
      },
    });

    if (verification.verified) {
      // Counter അപ്ഡേറ്റ് ചെയ്ത് Google Sheet സേവ് ചെയ്യുന്നു
      userCred.counter = verification.authenticationInfo.newCounter;
      matchedUser.set('biometric_data', JSON.stringify(userCred));
      await matchedUser.save();

      // സാധാരണ ലോഗിൻ പോലെ എല്ലാ പെർമിഷനുകളും സെഷനിൽ സെറ്റ് ചെയ്യുന്നു
      setUserSession(req, matchedUser);
      return res.json({ verified: true, redirectUrl: '/dashboard' });
    }
    res.status(400).json({ verified: false, error: 'Biometric verification failed' });
  } catch (error) {
    res.status(400).json({ verified: false, error: error.message });
  }
});

router.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

module.exports = router;