require('dotenv').config();
const express = require('express');
const path = require('path');
const cookieSession = require('cookie-session');

const authRoutes = require('./routes/authRoutes');
const settingsRoutes = require('./routes/settingsRoutes');
const admissionRoutes = require('./routes/admissionRoutes');
const studentRoutes = require('./routes/studentRoutes');
const attendanceRoutes = require('./routes/attendanceRoutes');
const portalRoutes = require('./routes/portalRoutes');

const app = express();
const PORT = process.env.PORT || 3000;

// Vercel proxy വിശ്വസിക്കാൻ ഇത് നിർബന്ധമാണ്
app.set('trust proxy', 1);

// Base Middlewares
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Persistent Cookie Session Setup (1 വർഷം വരെ ലോഗിൻ നിലനിൽക്കും)
app.use(cookieSession({
  name: 'maslak_session',
  keys: [process.env.SESSION_SECRET || 'your_super_secret_key_123'],
  maxAge: 365 * 24 * 60 * 60 * 1000, // 365 ദിവസം
  secure: process.env.NODE_ENV === 'production',
  httpOnly: true,
  sameSite: 'lax'
}));

// Expose logged-in user to all EJS views
app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  next();
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.get('/.well-known/appspecific/com.chrome.devtools.json', (req, res) => {
  res.status(204).end();
});

// Mount Modular Routes
app.use('/', authRoutes);
app.use('/', settingsRoutes);
app.use('/', admissionRoutes);
app.use('/', studentRoutes);
app.use('/', attendanceRoutes);
app.use('/', portalRoutes);

// ലോക്കൽ കമ്പ്യൂട്ടറിൽ റൺ ചെയ്യുമ്പോൾ മാത്രം listen പ്രവർത്തിക്കാൻ
if (process.env.NODE_ENV !== 'production') {
  app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
}

// Vercel-ന് വേണ്ടി app export ചെയ്യുന്നു
module.exports = app;