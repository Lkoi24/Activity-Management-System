const { AuthService, UserRepository } = require('./models');

async function authMiddleware(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized - please log in' });
  }
  try {
    const payload = AuthService.verify(auth.split(' ')[1]);
    req.auth = payload;
    req.user = await UserRepository.findUserBy_ID(payload.user_ID);
    if (!req.user) return res.status(401).json({ error: 'User not found' });
    next();
  } catch {
    return res.status(401).json({ error: 'Session expired - please log in again' });
  }
}

function organizerOnly(req, res, next) {
  if (req.user?.role !== 'organizer') {
    return res.status(403).json({ error: 'This action is available to organizers only' });
  }
  next();
}

function adminOnly(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

function organizerOrAdmin(req, res, next) {
  if (!['organizer', 'admin'].includes(req.user?.role)) {
    return res.status(403).json({ error: 'Organizer or admin access required' });
  }
  next();
}

module.exports = { authMiddleware, organizerOnly, adminOnly, organizerOrAdmin };
