const SPIN_COST = 5.0;

// Exact prizes and winning probabilities from table (total = 100%)
const RAFFLE_PRIZES = [
  { label: '0.00 GHS', amount: 0, weight: 12.5 },
  { label: '0.50 GHS', amount: 0.5, weight: 12.5 },
  { label: '1.00 GHS', amount: 1, weight: 12.5 },
  { label: '3.00 GHS', amount: 3, weight: 12.5 },
  { label: '5.00 GHS', amount: 5, weight: 12.5 },
  { label: '10.00 GHS', amount: 10, weight: 12.5 },
  { label: '15.00 GHS', amount: 15, weight: 12.5 },
  { label: '50.00 GHS', amount: 50, weight: 12.5 },
  { label: '250.00 GHS', amount: 250, weight: 0 },
  { label: '1,000.00 GHS', amount: 1000, weight: 0 }
];

function pickWeightedPrize() {
  const totalWeight = RAFFLE_PRIZES.reduce((sum, item) => sum + item.weight, 0);
  let roll = Math.random() * totalWeight;
  for (const prize of RAFFLE_PRIZES) {
    roll -= prize.weight;
    if (roll <= 0) {
      return prize;
    }
  }
  return RAFFLE_PRIZES[0];
}

function getEffectiveUserId(req) {
  return req.user?.id || req.user?.user_id || req.user?.userId || null;
}

// Ensure spin_records table exists safely when routes initialize
async function ensureSpinTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS spin_records (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      spin_cost DECIMAL(12, 2) NOT NULL DEFAULT 5.00,
      reward_amount DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
      reward_label VARCHAR(50) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch((err) => {
    console.warn('Could not verify spin_records table automatically:', err.message);
  });
}

// POST /api/spin/claim
const claimSpin = async (req, res, db) => {
  const userId = getEffectiveUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, message: 'Unauthorized: User ID missing from token' });
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    // Lock user row and check balance (supports both user_id and id)
    const [users] = await connection.execute(
      `SELECT id, user_id, balance FROM users WHERE user_id = ? OR id = ? LIMIT 1 FOR UPDATE`,
      [userId, userId]
    );

    if (users.length === 0) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const dbUser = users[0];
    const resolvedUserId = dbUser.user_id || dbUser.id;
    const currentBalance = parseFloat(dbUser.balance || 0);

    if (currentBalance < SPIN_COST) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: `Insufficient balance. You need at least ${SPIN_COST.toFixed(2)} GHS to spin.`
      });
    }

    const prize = pickWeightedPrize();
    const rewardAmount = Number(prize.amount.toFixed(2));
    const netDelta = Number((rewardAmount - SPIN_COST).toFixed(2));

    // Apply net balance change (deduct 5.00 GHS spin cost, credit rewardAmount)
    await connection.execute(
      `UPDATE users SET balance = balance + ? WHERE user_id = ? OR id = ?`,
      [netDelta, resolvedUserId, dbUser.id]
    );

    // Record spin cost debit
    await connection.execute(
      `INSERT INTO transactions (user_id, title, type, amount, status, created_at)
       VALUES (?, 'Raffle Spin Cost', 'SPIN_COST', ?, 'success', NOW())`,
      [resolvedUserId, -SPIN_COST]
    ).catch(() => {});

    // Record spin reward credit if won
    if (rewardAmount > 0) {
      await connection.execute(
        `INSERT INTO transactions (user_id, title, type, amount, status, created_at)
         VALUES (?, ?, 'SPIN_REWARD', ?, 'success', NOW())`,
        [resolvedUserId, `Raffle Win (${prize.label})`, rewardAmount]
      ).catch(() => {});
    }

    // Record spin history item
    await connection.execute(
      `INSERT INTO spin_records (user_id, spin_cost, reward_amount, reward_label)
       VALUES (?, ?, ?, ?)`,
      [resolvedUserId, SPIN_COST, rewardAmount, prize.label]
    ).catch(() => {});

    const [updatedRows] = await connection.execute(
      `SELECT balance FROM users WHERE user_id = ? OR id = ? LIMIT 1`,
      [resolvedUserId, dbUser.id]
    );
    const updatedBalance = parseFloat(updatedRows[0]?.balance || 0);

    await connection.commit();

    return res.json({
      success: true,
      spinCost: SPIN_COST,
      rewardAmount,
      rewardLabel: prize.label,
      balance: updatedBalance
    });
  } catch (error) {
    await connection.rollback();
    console.error('Spin claim error:', error);
    return res.status(500).json({ success: false, message: 'Failed to process spin on server' });
  } finally {
    connection.release();
  }
};

// GET /api/spin/history
const getSpinHistory = async (req, res, db) => {
  const userId = getEffectiveUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, message: 'Unauthorized: User ID missing from token' });
  }

  try {
    const [users] = await db.query(
      `SELECT id, user_id FROM users WHERE user_id = ? OR id = ? LIMIT 1`,
      [userId, userId]
    );

    const candidateIds = new Set([userId]);
    if (users.length > 0) {
      if (users[0].id !== undefined && users[0].id !== null) candidateIds.add(users[0].id);
      if (users[0].user_id !== undefined && users[0].user_id !== null) candidateIds.add(users[0].user_id);
    }

    const idsArray = Array.from(candidateIds);
    const placeholders = idsArray.map(() => '?').join(', ');

    const [rows] = await db.query(
      `SELECT id, spin_cost, reward_amount, reward_label, created_at
       FROM spin_records
       WHERE user_id IN (${placeholders})
       ORDER BY id DESC
       LIMIT 10`,
      idsArray
    );

    return res.json({ success: true, history: rows });
  } catch (error) {
    console.error('Spin history error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load spin history' });
  }
};

async function mountSpinRoutes(app, db, verifyToken) {
  await ensureSpinTable(db);
  app.post('/api/spin/claim', verifyToken, (req, res) => claimSpin(req, res, db));
  app.get('/api/spin/history', verifyToken, (req, res) => getSpinHistory(req, res, db));
}

module.exports = { mountSpinRoutes, claimSpin, getSpinHistory };
