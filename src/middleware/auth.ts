import { Request, Response, NextFunction } from 'express';
import { UserModel, AllowedUserModel } from '../db/models.ts';
import { verifyAuthToken } from '../lib/authCrypto.ts';

export interface AuthRequest extends Request {
  user?: any;
  dbUser?: any;
}

export const requireAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing token' });
  }

  const token = authHeader.split('Bearer ')[1];

  try {
    const decoded = verifyAuthToken(token);
    if (!decoded) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or expired session token' });
    }

    const dbAccount: any = await AllowedUserModel.findOne({
      $or: [
        { username: decoded.username },
        { id: decoded.sub },
      ],
      status: 'active',
    }).lean();

    if (!dbAccount) {
      return res.status(403).json({
        error: 'Access Denied: Account is suspended or no longer exists.',
        unauthorized: true,
      });
    }

    const uid = `user_${dbAccount.id}`;
    const role = dbAccount.role || 'user';
    const email = (dbAccount.email || decoded.email || `${dbAccount.username}@indushealthplus.com`).toLowerCase().trim();
    const username = dbAccount.username || decoded.username;
    const name = dbAccount.name || username;

    req.user = { uid, id: dbAccount.id, username, email, name, role };
    req.dbUser = { id: uid, uid, username, email, name, role };

    try {
      await UserModel.findOneAndUpdate(
        { uid },
        { $set: { id: uid, uid, username, email, role } },
        { upsert: true, new: true }
      );
    } catch {
      // Non-fatal profile sync error
    }

    next();
  } catch (error) {
    console.error('Error verifying session token:', error);
    return res.status(401).json({ error: 'Unauthorized: Invalid session' });
  }
};

export default requireAuth;
