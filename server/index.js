require('dotenv').config();
const path = require('path');
const express = require('express');
const appDataRoutes = require('./routes/appData');
const entriesRoutes = require('./routes/entries');
const uploadsRoutes = require('./routes/uploads');
const { query } = require('./db/pool');

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; img-src 'self' data:;"
  );
  next();
});
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

app.get('/api/health', async (req, res) => {
  try {
    await query('SELECT 1');
    res.json({ ok: true, db: 'connected' });
  } catch (err) {
    res.status(503).json({ ok: false, db: 'disconnected', error: err.message });
  }
});

app.use('/api', appDataRoutes);
app.use('/api/entries', entriesRoutes);
app.use('/api/upload', uploadsRoutes);

app.use(express.static(path.join(__dirname, '../web')));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../web/index.html'));
});

app.listen(PORT, () => {
  console.log(`Vault server running at http://localhost:${PORT}`);
});
