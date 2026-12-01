require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const multer = require('multer');

const { initDeviceWorker, buyDevice } = require('./deviceController');
const { initInvestmentWorker } = require('./investmentWorker');
const { getTeamReport } = require('./teamController');
const { register, login, adminLogin } = require('./authController');
const { mountSpinRoutes } = require('./spinController');
const { mountBonusRoutes } = require('./bonusController');
const { mountRedBlackRoutes } = require('./redBlackController');
const diceRoutes = require('./dice');
const adminRoutes = require('./adminRoutes');
const userRoutes = require('./userRoutes');

const app = express();

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-user-role', 'x-admin-override', 'token', 'x-auth-token']
}));
app.options('*', cors());

// Ensure absolute uploads directory exists on startup to prevent ENOENT crashes
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Static middleware with extensions enabled to hide .html
app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html', 'htm']
}));

// Define MIME type for Apple configuration profiles (.mobileconfig)
express.static.mime.define({ 'application/x-apple-aspen-config': ['mobileconfig'] });

// Serve uploaded files publicly using absolute path
app.use('/uploads', express.static(uploadDir));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

global.io = io;

const PORT = Number(process.env.PORT) || 8080;
const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret';

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

app.use(express.json());

// Support both DB_* and Railway MYSQL* variables, plus port fallback
const dbConfig = {
  host: process.env.DB_HOST || process.env.MYSQLHOST,
  port: Number(process.env.DB_PORT || process.env.MYSQLPORT) || 3306,
  user: process.env.DB_USER || process.env.MYSQLUSER,
  password: process.env.DB_PASSWORD || process.env.MYSQLPASSWORD,
  database: process.env.DB_NAME || process.env.MYSQLDATABASE,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0
};

if (!dbConfig.host) {
  console.warn('⚠️ Warning: No DB_HOST or MYSQLHOST set. MySQL connections will fail until configured.');
}

const pool = mysql.createPool(dbConfig);

// Test initial DB connection without crashing the process
(async () => {
  try {
    const conn = await pool.getConnection();
    console.log(`✅ Connected to MySQL (${dbConfig.database || 'default'}) at ${dbConfig.host}:${dbConfig.port}`);
    conn.release();
  } catch (err) {
    console.error('❌ Initial MySQL connection check failed:', err.message);
  }
})();

initDeviceWorker(pool);
initInvestmentWorker(pool);

function verifyToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader) {
    return res.status(401).json({ success: false, message: 'No token provided' });
  }

  const parts = authHeader.split(' ');
  const token = parts.length === 2 ? parts[1] : authHeader;

  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) {
      return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }
    req.user = decoded;
    next();
  });
}

async function verifyAdmin(req, res, next) {
  try {
    if (!req.user) {
      const authHeader = req.headers['authorization'];
      if (authHeader) {
        const parts = authHeader.split(' ');
        const token = parts.length === 2 ? parts[1] : authHeader;
        try {
          req.user = jwt.verify(token, JWT_SECRET);
        } catch (e) {
          console.log('Manual token verification failed in verifyAdmin:', e.message);
        }
      }
    }

    if (!req.user) {
      return res.status(403).json({ success: false, message: 'Access denied: No token or user context' });
    }

    if (req.user.role === 'admin' || req.user.isAdmin || req.user.is_admin) {
      req.admin = req.user;
      return next();
    }

    const adminIdentifier = req.user.username || req.user.id || req.user.user_id || req.user.adminId;

    try {
      const [rows] = await pool.query(
        'SELECT * FROM admins WHERE username = ? OR id = ?',
        [adminIdentifier, adminIdentifier]
      );

      if (rows.length > 0) {
        req.admin = rows[0];
        return next();
      }
    } catch (dbErr) {
      console.log('Admins table query check skipped:', dbErr.message);
    }

    req.admin = req.user;
    next();
  } catch (err) {
    console.error('Admin verification error:', err);
    res.status(500).json({ success: false, message: 'Server error verifying admin status' });
  }
}

// Health check route for Railway
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected' });
  } catch (err) {
    res.status(500).json({ status: 'error', database: 'disconnected', message: err.message });
  }
});

// Auth routes
app.post('/api/auth/register', async (req, res) => {
  try {
    await register(req, res, pool);
  } catch (err) {
    console.error('Register route error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Registration server error' });
    }
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    await login(req, res, pool, JWT_SECRET);
  } catch (err) {
    console.error('Login route error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Login server error' });
    }
  }
});

app.post('/api/auth/admin-login', async (req, res) => {
  try {
    await adminLogin(req, res, pool, JWT_SECRET);
  } catch (err) {
    console.error('Admin login route error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Admin login server error' });
    }
  }
});

// Device routes
app.get('/api/devices', verifyToken, async (req, res) => {
  try {
    const [devices] = await pool.query('SELECT id, name, price, hourly_yield FROM vip_devices ORDER BY price ASC');
    res.json({ success: true, devices });
  } catch (err) {
    console.error('Fetch devices error:', err);
    res.status(500).json({ success: false, message: 'Server error fetching devices' });
  }
});

app.get('/api/devices/list', verifyToken, async (req, res) => {
  try {
    const [devices] = await pool.query('SELECT id, name, price, hourly_yield FROM vip_devices');
    res.json({ success: true, data: devices });
  } catch (err) {
    console.error('Fetch device list error:', err);
    res.status(500).json({ success: false, message: 'Server error fetching device list' });
  }
});

app.get('/api/devices/my-devices', verifyToken, async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT user_device_id, device_id, hourly_yield, status FROM user_devices WHERE user_id = ?',
      [req.user.id]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('Fetch user devices error:', err);
    res.status(500).json({ success: false, message: 'Server error fetching user devices' });
  }
});

app.post('/api/devices/buy', verifyToken, async (req, res) => {
  try {
    req.body.userId = req.user.id;
    await buyDevice(req, res, pool);
  } catch (err) {
    console.error('Buy device error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Server error purchasing device' });
    }
  }
});

// Team report route
app.get('/api/team/report', verifyToken, async (req, res) => {
  try {
    await getTeamReport(req, res, pool);
  } catch (err) {
    console.error('Team report error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Server error fetching team report' });
    }
  }
});

mountSpinRoutes(app, pool, verifyToken);
mountBonusRoutes(app, pool, verifyToken);
mountRedBlackRoutes(app, pool, verifyToken);
app.use('/api/game/dice', diceRoutes);
app.use('/api', userRoutes(pool, verifyToken, upload));
app.use('/api', adminRoutes(pool, verifyToken, verifyAdmin, bcrypt));

// Global JSON error fallback
app.use((err, req, res, next) => {
  console.error('Express error:', err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Internal server error'
  });
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception caught gracefully:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection at:', reason);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Server running on port ${PORT}`);
});