import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import dotenv from 'dotenv';
import Pusher from 'pusher';
import { v2 as cloudinary } from 'cloudinary';
import { 
  connectToDatabase, 
  insertMessage, 
  deleteMessage 
} from './db/mongodb.js';
import { createSupabaseUserClient, supabaseAdmin } from './db/supabase.js';
import authRouter from './auth/controller.js';
import { verifyAccessToken } from './auth/utils/jwt.js';
import { runMigrations } from './db/migrate.js';

// Testing & Hardening Requirements
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { redisRest, connectRedis, closeRedis, getRedisCommandCount } from './db/redis.js';
import { Queue } from 'bullmq';
import { setPushQueue, isUserOffline, enqueuePushForUser } from './services/pushService.js';
import webpush from 'web-push';
import {
  joinRoomSchema,
  socketSendMessageSchema,
  typingSchema,
  rawWsMessageSchema
} from './validation.js';

dotenv.config();

const maskEmail = (email = '') => {
  const [name, domain] = email.split('@');
  return domain ? `${name.slice(0, 2)}***@${domain}` : '***';
};

const isEncrypted = (body) => typeof body === 'string' && body.startsWith('e2e1:');

function generateMockEmbedding(text) {
  const vector = new Array(384).fill(0);
  if (!text) return vector;
  for (let i = 0; i < text.length; i++) {
    const charCode = text.charCodeAt(i);
    for (let j = 0; j < 384; j++) {
      vector[j] += Math.sin(charCode * (j + 1) + i);
    }
  }
  let magnitude = 0;
  for (let j = 0; j < 384; j++) {
    magnitude += vector[j] * vector[j];
  }
  magnitude = Math.sqrt(magnitude);
  if (magnitude > 0) {
    for (let j = 0; j < 384; j++) {
      vector[j] /= magnitude;
    }
  }
  return vector;
}

// 1. Initialize Serverless Realtime Engine (Pusher)
const pusherAppId = process.env.PUSHER_APP_ID;
const pusherKey = process.env.PUSHER_KEY;
const pusherSecret = process.env.PUSHER_SECRET;
const pusherCluster = process.env.PUSHER_CLUSTER || 'ap2';

if (!pusherAppId || !pusherKey || !pusherSecret) {
  console.error('[STARTUP ERROR] Missing required Pusher environment variables: PUSHER_APP_ID, PUSHER_KEY, PUSHER_SECRET');
  console.error('[ACTION REQUIRED] Set these variables in your Render/hosting environment settings.');
}

const pusher = pusherAppId && pusherKey && pusherSecret
  ? new Pusher({
      appId: pusherAppId,
      key: pusherKey,
      secret: pusherSecret,
      cluster: pusherCluster,
      useTLS: true
    })
  : null;

// 2. In-process SSE client registry — zero external dependencies, works always
// Map: roomId -> Set of SSE response objects
const sseClients = new Map();

function broadcastToSSE(roomId, event, data) {
  const clients = sseClients.get(roomId);
  if (!clients || clients.size === 0) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(payload); } catch (e) { clients.delete(res); }
  }
}
if (process.env.CLOUDINARY_CLOUD_NAME) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  });
}

const app = express();

const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:8080',
  'https://ekam-woad.vercel.app',
  ...(process.env.FRONTEND_URL || '').split(',').map(o => o.trim().replace(/\/$/, ''))
].filter(Boolean);
const isAllowedOrigin = (origin) => {
  const clean = origin.trim().replace(/\/$/, '');
  return allowedOrigins.includes(clean) || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(clean);
};

app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    if (isAllowedOrigin(origin)) return callback(null, true);
    return callback(new Error('Blocked by CORS'), false);
  },
  credentials: true
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Simple memory store fallback for rate-limiting on stateless instances
const ipUploadLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 });
const userUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 50,
  // Use the built‑in ipKeyGenerator for IPv6 safety; fall back to user ID when authenticated
  keyGenerator: (req) => req.user?.id || ipKeyGenerator(req)
});

const allowedMimeTypes = [
  // Images
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml', 'image/avif',
  // Video
  'video/mp4', 'video/quicktime', 'video/webm', 'video/x-msvideo', 'video/x-matroska',
  // Audio
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/aac', 'audio/mp4',
  // Documents
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  // Archives
  'application/zip',
  'application/x-zip-compressed',
  'application/x-rar-compressed',
  'application/x-7z-compressed',
  'application/gzip',
  'application/x-tar',
  // Text
  'text/plain',
  'text/csv',
  'application/json',
];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (allowedMimeTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${file.mimetype}. Supported: images, videos, PDFs, documents, archives, text files.`), false);
    }
  }
});

// Authentication Middleware
export async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid token' });
  }
  const token = authHeader.split(' ')[1];
  try {
    const payload = verifyAccessToken(token);
    req.user = { id: payload.sub, email: payload.email, displayName: payload.displayName };
    req.token = token;
    return next();
  } catch (err) {
    // Fallback to Supabase admin verification for test scripts / native Supabase sessions
    try {
      const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
      if (!error && user) {
        req.user = {
          id: user.id,
          email: user.email,
          displayName: user.user_metadata?.display_name || user.email.split('@')[0]
        };
        req.token = token;
        return next();
      }
    } catch (sbErr) {}
    return res.status(401).json({ error: 'Invalid or expired session profile' });
  }
}

import crypto from 'crypto';

// REST Endpoints
app.get('/health', (req, res) => res.status(200).json({ status: 'OK' }));
app.use('/auth', authRouter);

// SSE Real-time Stream — zero external dependencies, works on all hosting
// Client connects once; server pushes 'new-message' events as they arrive
// NOTE: EventSource cannot set custom headers, so token is passed as query param
app.get('/api/sse/room/:roomId', async (req, res) => {
  const { roomId } = req.params;

  // Authenticate via query param (EventSource can't set Authorization header)
  const token = req.query.token || (req.headers.authorization?.split(' ')[1]);
  if (!token) return res.status(401).json({ error: 'No auth token' });

  try {
    // Verify JWT (reuse same logic as requireAuth)
    const payload = verifyAccessToken(token);
    req.user = { id: payload.id || payload.sub, email: payload.email };
  } catch (e) {
    try {
      const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
      if (error || !user) return res.status(401).json({ error: 'Invalid token' });
      req.user = { id: user.id, email: user.email };
    } catch {
      return res.status(401).json({ error: 'Invalid token' });
    }
  }

  try {
    if (!(await getMembership(roomId, req.user.id))) return res.status(403).json({ error: 'Not a member of this room' });
  } catch {
    return res.status(500).json({ error: 'Membership check failed' });
  }

  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // Disable Nginx buffering
  res.flushHeaders();

  // Send a heartbeat immediately so the client knows the connection is alive
  res.write(': connected\n\n');

  // Register this client
  if (!sseClients.has(roomId)) sseClients.set(roomId, new Set());
  sseClients.get(roomId).add(res);

  // Heartbeat every 25s to keep connection alive through load balancers
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (e) { clearInterval(heartbeat); }
  }, 25000);

  // Cleanup on disconnect
  req.on('close', () => {
    clearInterval(heartbeat);
    const clients = sseClients.get(roomId);
    if (clients) {
      clients.delete(res);
      if (clients.size === 0) sseClients.delete(roomId);
    }
  });
});




app.get('/api/users/search', requireAuth, async (req, res) => {
  const { q } = req.query;
  if (!q || typeof q !== 'string' || !q.trim()) {
    return res.json({ users: [] });
  }

  try {
    // Strip PostgREST filter syntax so the query cannot add its own conditions.
    const queryStr = q.trim().replace(/[,()%*\\:]/g, '').slice(0, 64);
    if (!queryStr) return res.json({ users: [] });
    const queryLower = queryStr.toLowerCase();
    // Emails are only matched exactly, and only shown in full to someone who already typed them.
    const hideEmail = (u) => (u.email?.toLowerCase() === queryLower ? u : { ...u, email: maskEmail(u.email) });

    // 1. Try querying with the username column
    try {
      const { data: users, error } = await supabaseAdmin
        .from('users')
        .select('id, display_name, email, avatar_url, status, username')
        .or(`display_name.ilike.%${queryStr}%,email.ilike.${queryStr},username.ilike.%${queryStr}%`)
        .neq('id', req.user.id)
        .limit(20);

      if (!error && users) {
        const filtered = users.map(hideEmail);
        return res.json({ users: filtered });
      }
      
      if (error && !error.message.includes('column') && !error.message.includes('does not exist')) {
        throw error;
      }
    } catch (dbErr) {
      // Fall through to fallback
    }

    // 2. Fallback: query without username column, then fetch usernames from auth
    const { data: users, error } = await supabaseAdmin
      .from('users')
      .select('id, display_name, email, avatar_url, status')
      .or(`display_name.ilike.%${queryStr}%,email.ilike.${queryStr}`)
      .neq('id', req.user.id)
      .limit(20);

    if (error) {
      throw error;
    }

    // Fetch auth users to see if we can match by username metadata
    const { data: authData } = await supabaseAdmin.auth.admin.listUsers();
    const authUsers = authData?.users || [];

    const mergedUsers = (users || []).map(u => {
      const au = authUsers.find(a => a.id === u.id);
      return {
        ...u,
        username: au?.user_metadata?.username || u.email.split('@')[0]
      };
    });

    // Also add any auth users that match by username but weren't in the DB search
    for (const au of authUsers) {
      if (au.id === req.user.id) continue;
      const username = au.user_metadata?.username?.toLowerCase() || '';
      if (username.includes(queryLower)) {
        if (!mergedUsers.some(u => u.id === au.id)) {
          mergedUsers.push({
            id: au.id,
            display_name: au.user_metadata?.display_name || au.email.split('@')[0],
            email: au.email,
            avatar_url: au.user_metadata?.avatar_url || null,
            status: 'offline',
            username: au.user_metadata?.username
          });
        }
      }
    }

    const filteredUsers = mergedUsers.map(hideEmail);
    return res.json({ users: filteredUsers.slice(0, 20) });
  } catch (err) {
    console.error('Error searching users:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Update username with 7-day cooldown
app.put('/api/users/username', requireAuth, async (req, res) => {
  const { username } = req.body;
  if (!username || typeof username !== 'string') {
    return res.status(400).json({ error: 'Username is required' });
  }

  const cleanUsername = username.trim().toLowerCase().replace(/\s+/g, '_');
  if (!/^[a-z0-9_]+$/.test(cleanUsername)) {
    return res.status(400).json({ error: 'Username can only contain alphanumeric characters and underscores.' });
  }

  if (cleanUsername.length < 3) {
    return res.status(400).json({ error: 'Username must be at least 3 characters long.' });
  }

  try {
    // 1. Fetch current profile to check cooldown and current username
    const { data: userProfile, error: profileErr } = await supabaseAdmin
      .from('users')
      .select('last_username_change, username')
      .eq('id', req.user.id)
      .single();

    if (profileErr || !userProfile) {
      return res.status(404).json({ error: 'User profile not found' });
    }

    if (userProfile.username === cleanUsername) {
      return res.json({ success: true, username: cleanUsername });
    }

    // Cooldown check (7 days)
    if (userProfile.last_username_change) {
      const lastChange = new Date(userProfile.last_username_change);
      const now = new Date();
      const sevenDaysInMs = 7 * 24 * 60 * 60 * 1000;
      const elapsed = now.getTime() - lastChange.getTime();

      if (elapsed < sevenDaysInMs) {
        const remainingMs = sevenDaysInMs - elapsed;
        const remainingDays = Math.ceil(remainingMs / (1000 * 60 * 60 * 24));
        return res.status(400).json({
          error: `You can only change your username once every 7 days. Please wait ${remainingDays} more day(s).`
        });
      }
    }

    // 2. Check if username is already taken by another user
    const { data: existingUser, error: checkError } = await supabaseAdmin
      .from('users')
      .select('id')
      .eq('username', cleanUsername)
      .maybeSingle();

    if (existingUser && existingUser.id !== req.user.id) {
      return res.status(409).json({ error: 'the name is already taken try something diffrent' });
    }

    // Also check auth user metadata for conflicting username
    let page = 1;
    const perPage = 100;
    let usernameConflict = false;
    while (true) {
      const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage });
      if (error || !data || !data.users) break;
      const match = data.users.find(u => 
        u.id !== req.user.id && 
        u.user_metadata?.username?.toLowerCase() === cleanUsername
      );
      if (match) {
        usernameConflict = true;
        break;
      }
      if (data.users.length < perPage) break;
      page++;
    }

    if (usernameConflict) {
      return res.status(409).json({ error: 'the name is already taken try something diffrent' });
    }

    // 3. Retrieve existing auth user to preserve metadata
    const { data: { user: authUser }, error: getUserErr } = await supabaseAdmin.auth.admin.getUserById(req.user.id);
    if (getUserErr || !authUser) {
      return res.status(500).json({ error: 'Failed to retrieve auth user record.' });
    }

    // Update metadata in Auth
    const { error: authUpdateErr } = await supabaseAdmin.auth.admin.updateUserById(req.user.id, {
      user_metadata: {
        ...(authUser.user_metadata || {}),
        username: cleanUsername
      }
    });

    if (authUpdateErr) {
      return res.status(500).json({ error: 'Failed to update auth metadata: ' + authUpdateErr.message });
    }

    // 4. Update username and timestamp in public.users table
    const { error: dbUpdateErr } = await supabaseAdmin
      .from('users')
      .update({
        username: cleanUsername,
        last_username_change: new Date().toISOString()
      })
      .eq('id', req.user.id);

    if (dbUpdateErr) {
      return res.status(500).json({ error: 'Failed to update database profile: ' + dbUpdateErr.message });
    }

    return res.json({
      success: true,
      message: 'Username updated successfully!',
      username: cleanUsername
    });
  } catch (err) {
    console.error('Error updating username:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Add a friend (Send request or accept if already sent by the other user)
app.post('/api/friends', requireAuth, async (req, res) => {
  const { friend_id, message } = req.body;
  if (!friend_id) {
    return res.status(400).json({ error: 'friend_id is required' });
  }
  if (friend_id === req.user.id) {
    return res.status(400).json({ error: 'You cannot add yourself as a friend' });
  }

  try {
    const { db } = await connectToDatabase();
    
    // Check if friendship or request already exists
    const existing = await db.collection('friendships').findOne({
      users: { $all: [req.user.id, friend_id] }
    });

    if (existing) {
      if (!existing.status || existing.status === 'accepted') {
        return res.status(400).json({ error: 'You are already friends with this user' });
      }
      if (existing.status === 'pending') {
        if (existing.sender_id === req.user.id) {
          return res.status(400).json({ error: 'Friend request already sent' });
        } else {
          // The other user sent a request to us, so clicking Add Friend accepts it!
          return await acceptFriendship(req.user.id, friend_id, existing._id, res);
        }
      }
    }

    // Insert pending friendship request
    await db.collection('friendships').insertOne({
      users: [req.user.id, friend_id],
      status: 'pending',
      sender_id: req.user.id,
      message: message || '',
      created_at: new Date()
    });

    return res.status(201).json({ message: 'Friend request sent successfully' });
  } catch (err) {
    console.error('Error sending friend request:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Helper function to accept friendship and create DM room
async function acceptFriendship(userId, friendId, friendshipId, res) {
  const { db } = await connectToDatabase();
  
  await db.collection('friendships').updateOne(
    { _id: friendshipId },
    { $set: { status: 'accepted' } }
  );

  // Automatically create a DM room in Supabase for them so they can chat
  const { data: friendUser } = await supabaseAdmin
    .from('users')
    .select('display_name')
    .eq('id', friendId)
    .single();

  const { data: meUser } = await supabaseAdmin
    .from('users')
    .select('display_name')
    .eq('id', userId)
    .single();

  const friendName = friendUser?.display_name || 'User';
  const myName = meUser?.display_name || 'User';
  const roomName = `${myName} & ${friendName} DM`;

  const roomId = crypto.randomUUID();
  
  // Insert room in Supabase
  const { error: roomError } = await supabaseAdmin
    .from('rooms')
    .insert({
      id: roomId,
      name: roomName,
      created_by: userId,
      type: 'dm'
    });

  if (!roomError) {
    // Add memberships
    await supabaseAdmin.from('room_members').insert([
      { room_id: roomId, user_id: userId, role: 'member' },
      { room_id: roomId, user_id: friendId, role: 'member' }
    ]);
  }

  if (ioInstance) {
    ioInstance.emit('friendship.added', { userId, friendId });
  }

  return res.status(200).json({ message: 'Friend request accepted', room_id: roomId });
}

// Accept a friend request
app.post('/api/friends/accept', requireAuth, async (req, res) => {
  const { friend_id } = req.body;
  if (!friend_id) {
    return res.status(400).json({ error: 'friend_id is required' });
  }

  try {
    const { db } = await connectToDatabase();
    const existing = await db.collection('friendships').findOne({
      users: { $all: [req.user.id, friend_id] },
      status: 'pending'
    });

    if (!existing) {
      return res.status(404).json({ error: 'No pending friend request found' });
    }

    return await acceptFriendship(req.user.id, friend_id, existing._id, res);
  } catch (err) {
    console.error('Error accepting friend request:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Decline a friend request
app.post('/api/friends/decline', requireAuth, async (req, res) => {
  const { friend_id } = req.body;
  if (!friend_id) {
    return res.status(400).json({ error: 'friend_id is required' });
  }

  try {
    const { db } = await connectToDatabase();
    const result = await db.collection('friendships').deleteOne({
      users: { $all: [req.user.id, friend_id] },
      status: 'pending'
    });

    if (result.deletedCount === 0) {
      return res.status(404).json({ error: 'No pending friend request found' });
    }

    return res.json({ message: 'Friend request declined successfully' });
  } catch (err) {
    console.error('Error declining friend request:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Get incoming friend requests
app.get('/api/friends/requests', requireAuth, async (req, res) => {
  try {
    const { db } = await connectToDatabase();
    const pendingRequests = await db.collection('friendships').find({
      users: req.user.id,
      status: 'pending',
      sender_id: { $ne: req.user.id }
    }).toArray();

    if (pendingRequests.length === 0) {
      return res.json({ requests: [] });
    }

    const senderIds = pendingRequests.map(r => r.sender_id);

    // Fetch user details from Supabase
    const { data: users, error } = await supabaseAdmin
      .from('users')
      .select('id, display_name, email, avatar_url, status')
      .in('id', senderIds);

    if (error) throw error;

    const { data: authData } = await supabaseAdmin.auth.admin.listUsers();
    const authUsers = authData?.users || [];

    const mappedRequests = pendingRequests.map(reqDoc => {
      const u = (users || []).find(user => user.id === reqDoc.sender_id);
      const au = authUsers.find(a => a.id === reqDoc.sender_id);
      return {
        id: reqDoc.sender_id,
        message: reqDoc.message,
        created_at: reqDoc.created_at,
        display_name: u?.display_name || u?.email?.split('@')[0] || 'User',
        email: u?.email,
        avatar_url: u?.avatar_url,
        username: au?.user_metadata?.username || u?.email?.split('@')[0]
      };
    });

    return res.json({ requests: mappedRequests });
  } catch (err) {
    console.error('Error getting friend requests:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Get current user's profile
app.get('/api/users/me', requireAuth, async (req, res) => {
  try {
    const { data: user, error } = await supabaseAdmin
      .from('users')
      .select('id, display_name, email, avatar_url, status, username, last_username_change')
      .eq('id', req.user.id)
      .single();

    if (error || !user) {
      return res.status(404).json({ error: 'User profile not found' });
    }

    // Fetch activity description from MongoDB
    const { db } = await connectToDatabase();
    const activityDoc = await db.collection('user_activities').findOne({ userId: req.user.id });
    user.activity_description = activityDoc ? activityDoc.activity_description : null;

    return res.json({ user });
  } catch (err) {
    console.error('Error fetching current user profile:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Update current user's activity description
app.put('/api/users/activity', requireAuth, async (req, res) => {
  const { activity_description } = req.body;
  if (activity_description === undefined) {
    return res.status(400).json({ error: 'activity_description is required' });
  }

  try {
    const { db } = await connectToDatabase();
    await db.collection('user_activities').updateOne(
      { userId: req.user.id },
      { $set: { activity_description, updatedAt: new Date() } },
      { upsert: true }
    );

    return res.json({ message: 'Activity description updated successfully', activity_description });
  } catch (err) {
    console.error('Error updating activity description:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Get all friends (only accepted/existing ones)
app.get('/api/friends', requireAuth, async (req, res) => {
  try {
    const { db } = await connectToDatabase();
    
    // Find all accepted friendships for current user
    const friendships = await db.collection('friendships').find({
      users: req.user.id,
      status: { $ne: 'pending' }
    }).toArray();

    if (friendships.length === 0) {
      return res.json({ friends: [] });
    }

    // Extract friend IDs
    const friendIds = friendships.map(f => f.users.find(id => id !== req.user.id));

    let users = [];
    // Try fetching with username column first
    try {
      const { data, error } = await supabaseAdmin
        .from('users')
        .select('id, display_name, email, avatar_url, status, username')
        .in('id', friendIds);

      if (!error && data) {
        users = data;
      } else {
        if (error && !error.message.includes('column') && !error.message.includes('does not exist')) {
          throw error;
        }
      }
    } catch (dbErr) {
      // Fall through to fallback
    }

    if (users.length === 0) {
      // Fallback: fetch without username, then merge from auth users
      const { data, error } = await supabaseAdmin
        .from('users')
        .select('id, display_name, email, avatar_url, status')
        .in('id', friendIds);

      if (error) {
        throw error;
      }

      const { data: authData } = await supabaseAdmin.auth.admin.listUsers();
      const authUsers = authData?.users || [];

      users = (data || []).map(u => {
        const au = authUsers.find(a => a.id === u.id);
        return {
          ...u,
          username: au?.user_metadata?.username || u.email.split('@')[0]
        };
      });
    }

    // Fetch activity descriptions from MongoDB for all these friends
    const activities = await db.collection('user_activities').find({
      userId: { $in: users.map(u => u.id) }
    }).toArray();

    const friendsWithActivity = users.map(u => {
      const act = activities.find(a => a.userId === u.id);
      const friendship = friendships.find(f => f.users.includes(u.id));
      const isFavorite = friendship && friendship.favorites && friendship.favorites.includes(req.user.id);
      const isMuted = friendship && friendship.muted_by && friendship.muted_by.includes(req.user.id);
      return {
        ...u,
        activity_description: act ? act.activity_description : null,
        isFavorite: !!isFavorite,
        isMuted: !!isMuted
      };
    });

    return res.json({ friends: friendsWithActivity });
  } catch (err) {
    console.error('Error getting friends:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Remove a friend
app.delete('/api/friends/:friendId', requireAuth, async (req, res) => {
  const { friendId } = req.params;
  const userId = req.user.id;
  try {
    const { db } = await connectToDatabase();
    await db.collection('friendships').deleteOne({
      users: { $all: [userId, friendId] }
    });

    const { data: myMemberships } = await supabaseAdmin
      .from('room_members')
      .select('room_id')
      .eq('user_id', userId);
    const { data: friendMemberships } = await supabaseAdmin
      .from('room_members')
      .select('room_id')
      .eq('user_id', friendId);

    if (myMemberships && friendMemberships) {
      const myRoomIds = myMemberships.map(m => m.room_id);
      const friendRoomIds = friendMemberships.map(m => m.room_id);
      const commonRoomIds = myRoomIds.filter(id => friendRoomIds.includes(id));

      if (commonRoomIds.length > 0) {
        const { data: dmRooms } = await supabaseAdmin
          .from('rooms')
          .select('id')
          .in('id', commonRoomIds)
          .eq('type', 'dm');

        if (dmRooms && dmRooms.length > 0) {
          const dmRoomId = dmRooms[0].id;
          await supabaseAdmin.from('room_members').delete().eq('room_id', dmRoomId);
          await supabaseAdmin.from('rooms').delete().eq('id', dmRoomId);

          await redisRest.del(`room_members:${dmRoomId}`);
          await redisRest.del(`user_rooms:${userId}`);
          await redisRest.del(`user_rooms:${friendId}`);
        }
      }
    }

    if (ioInstance) {
      ioInstance.emit('friendship.removed', { userId, friendId });
    }

    return res.json({ success: true, message: 'Friend removed successfully' });
  } catch (err) {
    console.error('Error removing friend:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Toggle Favorite Friend
app.put('/api/friends/:friendId/favorite', requireAuth, async (req, res) => {
  const { friendId } = req.params;
  const { isFavorite } = req.body;
  const userId = req.user.id;
  try {
    const { db } = await connectToDatabase();
    const friendship = await db.collection('friendships').findOne({
      users: { $all: [userId, friendId] }
    });
    if (!friendship) return res.status(404).json({ error: 'Friendship not found' });

    let favorites = friendship.favorites || [];
    if (isFavorite) {
      if (!favorites.includes(userId)) {
        favorites.push(userId);
      }
    } else {
      favorites = favorites.filter(id => id !== userId);
    }

    await db.collection('friendships').updateOne(
      { _id: friendship._id },
      { $set: { favorites } }
    );

    return res.json({ success: true, isFavorite });
  } catch (err) {
    console.error('Error toggling favorite:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Toggle Mute Friend (mark DM room members or friendship document)
app.put('/api/friends/:friendId/mute', requireAuth, async (req, res) => {
  const { friendId } = req.params;
  const { isMuted } = req.body;
  const userId = req.user.id;
  try {
    const { db } = await connectToDatabase();
    const friendship = await db.collection('friendships').findOne({
      users: { $all: [userId, friendId] }
    });
    if (!friendship) return res.status(404).json({ error: 'Friendship not found' });

    let muted_by = friendship.muted_by || [];
    if (isMuted) {
      if (!muted_by.includes(userId)) {
        muted_by.push(userId);
      }
    } else {
      muted_by = muted_by.filter(id => id !== userId);
    }

    await db.collection('friendships').updateOne(
      { _id: friendship._id },
      { $set: { muted_by } }
    );

    return res.json({ success: true, isMuted });
  } catch (err) {
    console.error('Error toggling mute:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Get group rooms
app.get('/api/rooms/groups', requireAuth, async (req, res) => {
  try {
    const { data: rooms, error } = await supabaseAdmin
      .from('rooms')
      .select('id, name, created_by, type, created_at, description')
      .eq('type', 'group');
    if (error) throw error;
    return res.json({ rooms });
  } catch (err) {
    console.error('Error fetching group rooms:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Create group room
app.post('/api/rooms/groups', requireAuth, async (req, res) => {
  const { name, description, userIds } = req.body;
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Group name is required' });
  }
  try {
    const roomId = crypto.randomUUID();
    const { data: room, error } = await supabaseAdmin
      .from('rooms')
      .insert({
        id: roomId,
        name: name.trim(),
        description: description ? description.trim() : null,
        created_by: req.user.id,
        type: 'group'
      })
      .select()
      .single();
    if (error) throw error;

    const membersToInsert = [
      { room_id: roomId, user_id: req.user.id, role: 'admin' }
    ];

    if (userIds && Array.isArray(userIds)) {
      userIds.forEach(uid => {
        if (uid !== req.user.id) {
          membersToInsert.push({ room_id: roomId, user_id: uid, role: 'member' });
        }
      });
    }

    const { error: memberError } = await supabaseAdmin.from('room_members').insert(membersToInsert);
    if (memberError) throw memberError;

    return res.status(201).json({ room });
  } catch (err) {
    console.error('Error creating group room:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Get or create DM room with a friend
app.post('/api/rooms/dm', requireAuth, async (req, res) => {
  const { friendId } = req.body;
  if (!friendId) {
    return res.status(400).json({ error: 'friendId is required' });
  }

  const userId = req.user.id;

  try {
    // 1. Find if a DM room already exists between userId and friendId
    const { data: myMemberships, error: myError } = await supabaseAdmin
      .from('room_members')
      .select('room_id')
      .eq('user_id', userId);

    if (myError) throw myError;

    const { data: friendMemberships, error: friendError } = await supabaseAdmin
      .from('room_members')
      .select('room_id')
      .eq('user_id', friendId);

    if (friendError) throw friendError;

    const myRoomIds = myMemberships.map(m => m.room_id);
    const friendRoomIds = friendMemberships.map(m => m.room_id);

    const commonRoomIds = myRoomIds.filter(id => friendRoomIds.includes(id));

    if (commonRoomIds.length > 0) {
      const { data: dmRooms, error: dmError } = await supabaseAdmin
        .from('rooms')
        .select('id')
        .in('id', commonRoomIds)
        .eq('type', 'dm')
        .limit(1);

      if (dmError) throw dmError;

      if (dmRooms && dmRooms.length > 0) {
        return res.json({ room_id: dmRooms[0].id });
      }
    }

    // 2. If no DM room exists, create one
    const { data: friendUser } = await supabaseAdmin
      .from('users')
      .select('display_name')
      .eq('id', friendId)
      .single();

    const { data: meUser } = await supabaseAdmin
      .from('users')
      .select('display_name')
      .eq('id', userId)
      .single();

    const friendName = friendUser?.display_name || 'User';
    const myName = meUser?.display_name || 'User';
    const roomName = `${myName} & ${friendName} DM`;

    const roomId = crypto.randomUUID();

    const { error: roomError } = await supabaseAdmin
      .from('rooms')
      .insert({
        id: roomId,
        name: roomName,
        created_by: userId,
        type: 'dm'
      });

    if (roomError) throw roomError;

    const { error: memberError } = await supabaseAdmin
      .from('room_members')
      .insert([
        { room_id: roomId, user_id: userId, role: 'member' },
        { room_id: roomId, user_id: friendId, role: 'member' }
      ]);

    if (memberError) throw memberError;

    return res.json({ room_id: roomId });
  } catch (err) {
    console.error('Error getting/creating DM room:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Get room details by ID (resolving DM names dynamically)
app.get('/api/rooms/:roomId', requireAuth, requireMember, async (req, res) => {
  const { roomId } = req.params;
  try {
    const { data: room, error } = await supabaseAdmin
      .from('rooms')
      .select('id, name, type, created_by, description')
      .eq('id', roomId)
      .single();

    if (error || !room) {
      return res.status(404).json({ error: 'Room not found' });
    }

    if (room.type === 'dm') {
      const { data: members, error: memberError } = await supabaseAdmin
        .from('room_members')
        .select('user_id')
        .eq('room_id', roomId);

      if (!memberError && members) {
        const otherMember = members.find(m => m.user_id !== req.user.id);
        if (otherMember) {
          room.dmRecipientId = otherMember.user_id;
          const { data: otherUser } = await supabaseAdmin
            .from('users')
            .select('display_name')
            .eq('id', otherMember.user_id)
            .single();
          if (otherUser) {
            room.name = otherUser.display_name;
          }
        }
      }
    }

    return res.json({ room });
  } catch (err) {
    console.error('Error fetching room details:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Get room members list
app.get('/api/rooms/:roomId/members', requireAuth, requireMember, async (req, res) => {
  const { roomId } = req.params;
  try {
    const { data: members, error } = await supabaseAdmin
      .from('room_members')
      .select('room_id, user_id, role, is_muted, created_at, users(id, display_name, email, avatar_url, status, username)')
      .eq('room_id', roomId);
    if (error) throw error;
    return res.json({ members });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Add more users/friends to a group
app.post('/api/rooms/:roomId/members', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  const { userIds } = req.body;
  if (!userIds || !Array.isArray(userIds) || userIds.length === 0) {
    return res.status(400).json({ error: 'userIds array is required' });
  }
  try {
    const { data: callerMembership, error: callerError } = await supabaseAdmin
      .from('room_members')
      .select('role')
      .eq('room_id', roomId)
      .eq('user_id', req.user.id)
      .single();
    if (callerError || !callerMembership) {
      return res.status(403).json({ error: 'You are not a member of this group' });
    }

    const inserts = userIds.map(uid => ({
      room_id: roomId,
      user_id: uid,
      role: 'member'
    }));
    const { error } = await supabaseAdmin.from('room_members').insert(inserts);
    if (error) throw error;

    await redisRest.del(`room_members:${roomId}`);
    for (const uid of userIds) {
      await redisRest.del(`user_rooms:${uid}`);
    }

    if (ioInstance) {
      ioInstance.emit('room.membership_updated', { roomId });
    }

    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Leave group
app.post('/api/rooms/:roomId/leave', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  const userId = req.user.id;
  try {
    // 1. Fetch caller membership role
    const { data: member, error: memberErr } = await supabaseAdmin
      .from('room_members')
      .select('role')
      .eq('room_id', roomId)
      .eq('user_id', userId)
      .single();

    if (memberErr || !member) {
      return res.status(403).json({ error: 'You are not a member of this group' });
    }

    if (member.role === 'admin') {
      // Fetch all members of this group
      const { data: allMembers, error: membersErr } = await supabaseAdmin
        .from('room_members')
        .select('user_id')
        .eq('room_id', roomId);

      if (membersErr) throw membersErr;

      const otherMembers = (allMembers || []).filter(m => m.user_id !== userId);

      if (otherMembers.length === 0) {
        // Owner is the last member, delete the room
        const { error: deleteRoomErr } = await supabaseAdmin
          .from('rooms')
          .delete()
          .eq('id', roomId);
        if (deleteRoomErr) throw deleteRoomErr;

        await redisRest.del(`room_members:${roomId}`);
        await redisRest.del(`user_rooms:${userId}`);

        if (ioInstance) {
          ioInstance.emit('room.membership_updated', { roomId });
        }

        return res.json({ success: true, roomDeleted: true });
      } else {
        // There are other members, owner must transfer ownership first
        return res.status(400).json({ error: 'You must transfer ownership to another member before leaving the group.' });
      }
    } else {
      // Normal member can just leave
      const { error } = await supabaseAdmin
        .from('room_members')
        .delete()
        .eq('room_id', roomId)
        .eq('user_id', userId);
      if (error) throw error;

      await redisRest.del(`room_members:${roomId}`);
      await redisRest.del(`user_rooms:${userId}`);

      if (ioInstance) {
        ioInstance.emit('room.membership_updated', { roomId });
      }

      return res.json({ success: true });
    }
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Transfer ownership of a group (admin role required)
app.post('/api/rooms/:roomId/transfer-ownership', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  const { targetUserId } = req.body;
  if (!targetUserId) {
    return res.status(400).json({ error: 'targetUserId is required' });
  }

  try {
    // 1. Fetch caller membership
    const { data: caller, error: callerErr } = await supabaseAdmin
      .from('room_members')
      .select('role')
      .eq('room_id', roomId)
      .eq('user_id', req.user.id)
      .single();
    if (callerErr || !caller || caller.role !== 'admin') {
      return res.status(403).json({ error: 'Only the primary admin/owner can transfer ownership' });
    }

    // 2. Fetch target membership
    const { data: target, error: targetErr } = await supabaseAdmin
      .from('room_members')
      .select('role')
      .eq('room_id', roomId)
      .eq('user_id', targetUserId)
      .single();
    if (targetErr || !target) {
      return res.status(404).json({ error: 'Target member is not in this group' });
    }

    // 3. Update target role to admin
    const { error: updateTargetErr } = await supabaseAdmin
      .from('room_members')
      .update({ role: 'admin' })
      .eq('room_id', roomId)
      .eq('user_id', targetUserId);
    if (updateTargetErr) throw updateTargetErr;

    // 4. Update caller role to member
    const { error: updateCallerErr } = await supabaseAdmin
      .from('room_members')
      .update({ role: 'member' })
      .eq('room_id', roomId)
      .eq('user_id', req.user.id);
    if (updateCallerErr) throw updateCallerErr;

    // 5. Update the room's created_by field
    const { error: updateRoomErr } = await supabaseAdmin
      .from('rooms')
      .update({ created_by: targetUserId })
      .eq('id', roomId);
    if (updateRoomErr) throw updateRoomErr;

    // 6. Clear caches
    await redisRest.del(`room_members:${roomId}`);
    await redisRest.del(`user_rooms:${req.user.id}`);
    await redisRest.del(`user_rooms:${targetUserId}`);

    // 7. Broadcast socket update
    if (ioInstance) {
      ioInstance.emit('room.membership_updated', { roomId });
    }

    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Kick a member (admin/co-admin role required)
app.post('/api/rooms/:roomId/kick', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  try {
    const { data: caller, error: callerErr } = await supabaseAdmin
      .from('room_members')
      .select('role')
      .eq('room_id', roomId)
      .eq('user_id', req.user.id)
      .single();
    if (callerErr || !caller) return res.status(403).json({ error: 'Unauthorized' });

    const { data: target, error: targetErr } = await supabaseAdmin
      .from('room_members')
      .select('role')
      .eq('room_id', roomId)
      .eq('user_id', userId)
      .single();
    if (targetErr || !target) return res.status(404).json({ error: 'Target member not found' });

    if (caller.role !== 'admin' && caller.role !== 'co-admin') {
      return res.status(403).json({ error: 'Only admins or co-admins can kick users' });
    }
    if (target.role === 'admin') {
      return res.status(403).json({ error: 'Cannot kick the primary admin' });
    }
    if (caller.role === 'co-admin' && target.role === 'co-admin') {
      return res.status(403).json({ error: 'Co-admins cannot kick other co-admins' });
    }

    const { error } = await supabaseAdmin
      .from('room_members')
      .delete()
      .eq('room_id', roomId)
      .eq('user_id', userId);
    if (error) throw error;

    await redisRest.del(`room_members:${roomId}`);
    await redisRest.del(`user_rooms:${userId}`);

    if (ioInstance) {
      ioInstance.emit('room.membership_updated', { roomId });
    }

    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Mute/unmute a member (admin/co-admin role required)
app.post('/api/rooms/:roomId/mute', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  const { userId, isMuted } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  try {
    const { data: caller, error: callerErr } = await supabaseAdmin
      .from('room_members')
      .select('role')
      .eq('room_id', roomId)
      .eq('user_id', req.user.id)
      .single();
    if (callerErr || !caller) return res.status(403).json({ error: 'Unauthorized' });

    const { data: target, error: targetErr } = await supabaseAdmin
      .from('room_members')
      .select('role')
      .eq('room_id', roomId)
      .eq('user_id', userId)
      .single();
    if (targetErr || !target) return res.status(404).json({ error: 'Target member not found' });

    if (caller.role !== 'admin' && caller.role !== 'co-admin') {
      return res.status(403).json({ error: 'Only admins or co-admins can mute users' });
    }
    if (target.role === 'admin') {
      return res.status(403).json({ error: 'Cannot mute the primary admin' });
    }
    if (caller.role === 'co-admin' && target.role === 'co-admin') {
      return res.status(403).json({ error: 'Co-admins cannot mute other co-admins' });
    }

    const { error } = await supabaseAdmin
      .from('room_members')
      .update({ is_muted: !!isMuted })
      .eq('room_id', roomId)
      .eq('user_id', userId);
    if (error) throw error;

    if (ioInstance) {
      ioInstance.emit('room.membership_updated', { roomId });
    }

    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Promote/demote a member (admin role required)
app.post('/api/rooms/:roomId/promote', requireAuth, async (req, res) => {
  const { roomId } = req.params;
  const { userId, role } = req.body;
  if (!userId || !role) return res.status(400).json({ error: 'userId and role are required' });
  if (role !== 'co-admin' && role !== 'member') {
    return res.status(400).json({ error: 'Role must be either co-admin or member' });
  }
  try {
    const { data: caller, error: callerErr } = await supabaseAdmin
      .from('room_members')
      .select('role')
      .eq('room_id', roomId)
      .eq('user_id', req.user.id)
      .single();
    if (callerErr || !caller) return res.status(403).json({ error: 'Unauthorized' });

    if (caller.role !== 'admin') {
      return res.status(403).json({ error: 'Only the primary admin can promote/demote members' });
    }

    const { error } = await supabaseAdmin
      .from('room_members')
      .update({ role })
      .eq('room_id', roomId)
      .eq('user_id', userId);
    if (error) throw error;

    if (ioInstance) {
      ioInstance.emit('room.membership_updated', { roomId });
    }

    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Vector semantic search for messages in a room
app.get('/api/rooms/:roomId/search', requireAuth, requireMember, async (req, res) => {
  const { roomId } = req.params;
  const { q } = req.query;
  if (!q) return res.status(400).json({ error: 'Search query is required' });
  try {
    const queryEmbedding = generateMockEmbedding(q);
    const queryEmbeddingStr = JSON.stringify(queryEmbedding);

    const { data: results, error } = await supabaseAdmin.rpc('match_messages', {
      query_embedding: queryEmbeddingStr,
      match_threshold: 0.1,
      match_count: 20,
      p_room_id: roomId
    });

    if (error) throw error;
    return res.json({ results: results || [] });
  } catch (err) {
    console.error('Vector search error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Pusher Channel Authentication Endpoint
app.post('/api/pusher/auth', requireAuth, async (req, res) => {
  if (!pusher) {
    console.error('[Pusher Auth] Pusher not initialized — check PUSHER_APP_ID, PUSHER_KEY, PUSHER_SECRET env vars on Render.');
    return res.status(503).json({ error: 'Real-time service unavailable. Pusher not configured on the server.' });
  }

  const socketId = req.body.socket_id;
  const channel = req.body.channel_name;
  
  if (!socketId || !channel) {
    return res.status(400).send('Missing socket_id or channel_name');
  }

  // Presence channel extra info
  const presenceData = {
    user_id: req.user.id,
    user_info: {
      email: req.user.email,
      displayName: req.user.displayName || req.user.email.split('@')[0]
    }
  };
  
  // Only your own user channel, and room channels of rooms you belong to.
  const userMatch = /^private-user-(.+)$/.exec(channel);
  const roomMatch = /^(?:private|presence)-room-(.+)$/.exec(channel);
  try {
    if (userMatch) {
      if (userMatch[1] !== req.user.id) return res.status(403).send('Forbidden');
    } else if (!roomMatch || !(await getMembership(roomMatch[1], req.user.id))) {
      return res.status(403).send('Forbidden');
    }
    const authResponse = channel.startsWith('presence-')
      ? pusher.authorizeChannel(socketId, channel, presenceData)
      : pusher.authorizeChannel(socketId, channel);
    return res.json(authResponse);
  } catch (err) {
    console.error('Pusher Auth error:', err.message);
    return res.status(403).send('Forbidden: ' + err.message);
  }
});

// ── End-to-end encryption: public device-key directory ────────────────────
// Browsers register the public half of their device key. Private keys never reach the server.
const MAX_DEVICES_PER_USER = 10;
const deviceKeySchema = z.object({
  deviceId: z.string().uuid(),
  publicKey: z.string().regex(/^[A-Za-z0-9+/]{86}[A-Za-z0-9+/=]{2}$/), // base64 raw P-256 point (65 bytes)
});

app.put('/api/keys', requireAuth, async (req, res) => {
  const parsed = deviceKeySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid device key' });
  const { deviceId, publicKey } = parsed.data;
  try {
    const { db } = await connectToDatabase();
    const keys = db.collection('device_keys');
    const existing = await keys.findOne({ _id: deviceId });
    if (existing) {
      // Keys are immutable: a device id can never be re-pointed to another key or user.
      if (existing.user_id !== req.user.id || existing.public_key !== publicKey) {
        return res.status(409).json({ error: 'Device id already registered' });
      }
      return res.json({ success: true });
    }
    const owned = await keys.find({ user_id: req.user.id }).sort({ created_at: 1 }).toArray();
    if (owned.length >= MAX_DEVICES_PER_USER) {
      await keys.deleteMany({ _id: { $in: owned.slice(0, owned.length - MAX_DEVICES_PER_USER + 1).map(k => k._id) } });
    }
    await keys.insertOne({ _id: deviceId, user_id: req.user.id, public_key: publicKey, created_at: new Date() });
    return res.status(201).json({ success: true });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ error: 'Device id already registered' });
    console.error('Device key registration failed:', err.message);
    return res.status(500).json({ error: 'Device key registration failed' });
  }
});

app.get('/api/keys/:deviceId', requireAuth, async (req, res) => {
  try {
    const { db } = await connectToDatabase();
    const key = await db.collection('device_keys').findOne({ _id: req.params.deviceId });
    if (!key) return res.status(404).json({ error: 'Unknown device' });
    return res.json({ userId: key.user_id, deviceId: key._id, publicKey: key.public_key });
  } catch (err) {
    return res.status(500).json({ error: 'Key lookup failed' });
  }
});

app.get('/api/rooms/:roomId/keys', requireAuth, requireMember, async (req, res) => {
  try {
    const { data: members, error } = await supabaseAdmin
      .from('room_members').select('user_id').eq('room_id', req.params.roomId);
    if (error) throw new Error(error.message);
    const { db } = await connectToDatabase();
    const keys = await db.collection('device_keys')
      .find({ user_id: { $in: members.map(m => m.user_id) } }).toArray();
    return res.json({ keys: keys.map(k => ({ userId: k.user_id, deviceId: k._id, publicKey: k.public_key })) });
  } catch (err) {
    return res.status(500).json({ error: 'Key lookup failed' });
  }
});

// Sync/Fetch Messages via REST HTTP
app.get('/messages', requireAuth, requireMember, async (req, res) => {
  let { room_id, before, limit } = req.query;
  if (!room_id) return res.status(400).json({ error: 'room_id required' });
  if (room_id === 'general') room_id = 'da3c6d7d-5a9e-4e4f-bbfb-dc874e4c278a';
  
  try {
    const lim = parseInt(limit, 10) || 50;
    const { db } = await connectToDatabase();
    const query = { room_id };
    if (before) query._id = { $lt: before };
    
    const msgs = await db.collection('messages').find(query).sort({ _id: -1 }).limit(lim).toArray();
    msgs.reverse();
    return res.json({ messages: msgs, nextCursor: msgs.length ? msgs[0]._id : null });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// File Upload directly to Cloudinary via API stream
app.post('/api/upload', requireAuth, ipUploadLimiter, userUploadLimiter, (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File too large. Maximum size is 50MB.' });
      }
      return res.status(400).json({ error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file selected. Please choose a file to upload.' });
    }

    const mimeType = req.file.mimetype;
    const fileSizeMB = (req.file.size / (1024 * 1024)).toFixed(1);

    // Determine Cloudinary resource_type
    let resourceType = 'auto';
    if (mimeType.startsWith('video/')) resourceType = 'video';
    else if (mimeType.startsWith('image/')) resourceType = 'image';
    else resourceType = 'raw'; // documents, archives, text

    const uploadStream = cloudinary.uploader.upload_stream(
      { folder: 'ekam/messages', resource_type: resourceType },
      (error, result) => {
        if (error) {
          console.error('[Cloudinary Upload Error]', error);
          return res.status(500).json({ error: 'Upload failed: ' + error.message });
        }
        res.json({
          secure_url: result.secure_url,
          public_id: result.public_id,
          resource_type: result.resource_type || resourceType,
          // Return the original MIME type so the frontend can display it correctly
          media_type: mimeType,
          file_size: req.file.size,
          original_name: req.file.originalname,
        });
      }
    );
    uploadStream.end(req.file.buffer);
  });
});

async function isRateLimited(userId) {
  const key = `rate_limit:send_message:${userId}`;
  try {
    const current = await redisRest.incr(key);
    if (current === 1) {
      await redisRest.expire(key, 10);
    }
    return current > 20;
  } catch (err) {
    console.error("Redis rate limiter error:", err.message);
    return false;
  }
}

// Complete Transactional Write Flow
app.post('/api/messages', requireAuth, requireMember, async (req, res) => {
  let { room_id, body, media_url, media_type, clientMessageId } = req.body;
  if (!room_id || (!body && !media_url)) return res.status(400).json({ error: 'Missing payload requirements' });
  if (req.membership?.is_muted) return res.status(403).json({ error: 'You are muted in this room' });
  body = body || '';
  if (room_id === 'general') room_id = 'da3c6d7d-5a9e-4e4f-bbfb-dc874e4c278a';

  const sender_id = req.user.id; 

  // Rate limit check: max 20 messages / 10s
  const rateLimitExceeded = await isRateLimited(sender_id);
  if (rateLimitExceeded) {
    return res.status(429).json({ error: 'Rate limit exceeded: max 20 messages per 10 seconds' });
  }

  let mongoDoc = null;

  try {
    // Step 2: Write to MongoDB (store clientMessageId for dedup)
    mongoDoc = await insertMessage({ room_id, sender_id, body, media_url, media_type, status: 'sent', clientMessageId: clientMessageId || null });

    // Step 3: Write to relational database layer (Supabase) using admin client to bypass token mismatch issues
    const embeddingStr = isEncrypted(body) ? null : JSON.stringify(generateMockEmbedding(body));
    const { data: supabaseMessage, error: supabaseError } = await supabaseAdmin
      .from('messages')
      .insert({ room_id, sender_id, content: body, media_url: media_url || null, media_type: media_type || null, embedding: embeddingStr })
      .select('id').single();

    if (supabaseError || !supabaseMessage) throw new Error(supabaseError?.message || 'Supabase rejection');

    // Step 4: Interlink references inside MongoDB index context
    const { db } = await connectToDatabase();
    await db.collection('messages').updateOne({ _id: mongoDoc._id }, { $set: { supabase_id: supabaseMessage.id } });

    // Check which room members are online to determine delivery status
    const members = await getRoomMembers(room_id);
    const onlineMembers = [];
    if (members.length > 0) {
      const values = await redisRest.mget(...members.map(id => `presence:${id}`)).catch(() => []);
      members.forEach((id, idx) => {
        if (id !== sender_id && values[idx] === 'online') onlineMembers.push(id);
      });
    }
    // If any recipient is online → delivered, else → sent
    const initialStatus = onlineMembers.length > 0 ? 'delivered' : 'sent';

    // Step 5: Broadcast real-time packet state over serverless web-hubs (Pusher)
    const broadcastPayloadBase = {
      _id: String(mongoDoc._id),
      clientMessageId: clientMessageId || null,
      room_id,
      sender_id,
      body,
      supabase_id: supabaseMessage.id,
      ts: Date.now(),
      media_url: media_url || null,
      media_type: media_type || null,
    };

    if (pusher) {
      // Broadcast to room channel (for users currently viewing the room)
      await pusher.trigger(`private-room-${room_id}`, 'new-message', broadcastPayloadBase)
        .catch(e => console.error("Realtime Broadcast Skip:", e.message));

      // Broadcast to each room member's private user channel (background/sidebar)
      try {
        for (const memberId of members) {
          if (memberId !== sender_id) {
            await pusher.trigger(`private-user-${memberId}`, 'new-message', broadcastPayloadBase)
              .catch(e => console.error(`Pusher background trigger for ${memberId} failed:`, e.message));
          }
        }
      } catch (err) {
        console.error("Failed background Pusher broadcast to members:", err.message);
      }
    } else {
      console.warn('[Pusher] Skipping real-time broadcast — Pusher not initialized (check env vars on Render).');
    }

    // Always broadcast via SSE (works without any external credentials)
    broadcastToSSE(room_id, 'new-message', broadcastPayloadBase);

    return res.status(201).json({ ...mongoDoc, supabase_id: supabaseMessage.id, status: initialStatus, clientMessageId: clientMessageId || null });
  } catch (err) {
    if (mongoDoc) {
      await deleteMessage(mongoDoc._id).catch(() => {});
    }
    return res.status(500).json({ error: 'Serverless execution rollback triggered: ' + err.message });
  }
});

// Mark messages as read and broadcast read receipts
app.post('/api/messages/read', requireAuth, requireMember, async (req, res) => {
  let { room_id } = req.body;
  if (!room_id) return res.status(400).json({ error: 'room_id is required' });
  if (room_id === 'general') room_id = 'da3c6d7d-5a9e-4e4f-bbfb-dc874e4c278a';

  const reader_id = req.user.id;

  try {
    const { db } = await connectToDatabase();
    // Find all unread messages in this room not sent by the reader
    const unreadMessages = await db.collection('messages').find({
      room_id,
      sender_id: { $ne: reader_id },
      status: { $ne: 'read' }
    }).toArray();

    if (unreadMessages.length === 0) {
      return res.json({ success: true, updated: 0 });
    }

    const messageIds = unreadMessages.map(m => String(m._id));

    // Update status to read in MongoDB
    await db.collection('messages').updateMany(
      { room_id, sender_id: { $ne: reader_id }, status: { $ne: 'read' } },
      { $set: { status: 'read', read_at: new Date() } }
    );

    // Broadcast read receipts to the room so senders see the update instantly
    const readReceiptPayload = { messageIds, reader_id, room_id, ts: Date.now() };
    broadcastToSSE(room_id, 'messages_read', readReceiptPayload);

    if (pusher) {
      // Find the senders and notify them on their private channels
      const senderIds = [...new Set(unreadMessages.map(m => m.sender_id).filter(Boolean))];
      for (const senderId of senderIds) {
        if (senderId !== reader_id) {
          await pusher.trigger(`private-user-${senderId}`, 'messages_read', readReceiptPayload)
            .catch(e => console.error(`Pusher read receipt for ${senderId} failed:`, e.message));
        }
      }
      await pusher.trigger(`private-room-${room_id}`, 'messages_read', readReceiptPayload)
        .catch(e => console.error('Pusher room read receipt failed:', e.message));
    }

    return res.json({ success: true, updated: messageIds.length });
  } catch (err) {
    console.error('Error marking messages as read:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

let ioInstance = null;

async function checkDatabaseSize() {
  try {
    const { db } = await connectToDatabase();
    const stats = await db.command({ dbStats: 1 });
    const storageSize = stats.storageSize || stats.dataSize || 0; // bytes
    const storageSizeMB = storageSize / (1024 * 1024);
    console.log(`📊 [MongoDB Monitor] Current database size: ${storageSizeMB.toFixed(2)} MB`);
    if (storageSizeMB >= 400) {
      console.warn(`âš ï¸ [MongoDB Monitor] WARNING: MongoDB database storage has reached ${storageSizeMB.toFixed(2)} MB, which is >= 80% of the 512 MB free tier limit!`);
    }
  } catch (err) {
    console.error('âŒ Failed to check MongoDB storage size:', err.message);
  }
}

// Database query helpers
async function getUserRooms(userId) {
  const cacheKey = `user_rooms:${userId}`;
  try {
    const cached = await redisRest.smembers(cacheKey);
    if (cached && cached.length > 0) {
      return cached;
    }
  } catch (err) {
    console.error('Redis cache fetch error:', err.message);
  }

  // Cache miss: query Supabase
  const { data, error } = await supabaseAdmin
    .from('room_members')
    .select('room_id')
    .eq('user_id', userId);

  if (error || !data) {
    console.error('Supabase fetch user rooms error:', error?.message);
    return [];
  }

  const roomIds = data.map(r => r.room_id);
  if (roomIds.length > 0) {
    try {
      await redisRest.sadd(cacheKey, ...roomIds);
      await redisRest.expire(cacheKey, 300); // 5 minutes TTL
    } catch (err) {
      console.error('Redis cache save error:', err.message);
    }
  }
  return roomIds;
}

async function getRoomMembers(roomId) {
  const cacheKey = `room_members:${roomId}`;
  try {
    const cached = await redisRest.smembers(cacheKey);
    if (cached && cached.length > 0) {
      return cached;
    }
  } catch (err) {
    console.error('Redis cache fetch error:', err.message);
  }

  // Cache miss: query Supabase
  const { data, error } = await supabaseAdmin
    .from('room_members')
    .select('user_id')
    .eq('room_id', roomId);

  if (error || !data) {
    console.error('Supabase fetch room members error:', error?.message);
    return [];
  }

  const memberIds = data.map(m => m.user_id);
  if (memberIds.length > 0) {
    try {
      await redisRest.sadd(cacheKey, ...memberIds);
      await redisRest.expire(cacheKey, 300); // 5 minutes TTL
    } catch (err) {
      console.error('Redis cache save error:', err.message);
    }
  }
  return memberIds;
}

/** Authoritative membership row ({ role, is_muted }) or null. Not cached, so kicks apply at once. */
async function getMembership(roomId, userId) {
  if (!roomId || !userId) return null;
  const { data, error } = await supabaseAdmin
    .from('room_members')
    .select('role, is_muted')
    .eq('room_id', roomId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

/** Express guard: 403 unless req.user belongs to the room named by roomId (params, query or body). */
async function requireMember(req, res, next) {
  let roomId = req.params.roomId || req.query.room_id || req.body?.room_id;
  if (roomId === 'general') roomId = 'da3c6d7d-5a9e-4e4f-bbfb-dc874e4c278a';
  try {
    const membership = await getMembership(roomId, req.user.id);
    if (!membership) return res.status(403).json({ error: 'You are not a member of this room' });
    req.membership = membership;
    return next();
  } catch (err) {
    return res.status(500).json({ error: 'Membership check failed' });
  }
}

/** Sends a presence change to the user's contacts only. */
function emitPresence(io, payload) {
  getUserContacts(payload.userId)
    .then(ids => ids.forEach(id => io.to(id).emit('presence.changed', payload)))
    .catch(err => console.error('Presence emit failed:', err.message));
}

async function getUserContacts(userId) {
  const roomIds = await getUserRooms(userId);
  const contactSets = new Set();
  for (const roomId of roomIds) {
    const members = await getRoomMembers(roomId);
    for (const memberId of members) {
      if (memberId !== userId) {
        contactSets.add(memberId);
      }
    }
  }
  return [...contactSets];
}

async function startServer() {
  console.log("🔗 Verifying external service connections...");
  try {
    const { db } = await connectToDatabase();
    await db.command({ ping: 1 });
    await checkDatabaseSize();
    
    if (process.env.CLOUDINARY_CLOUD_NAME) {
      await cloudinary.api.ping();
    }
    
    await runMigrations();
    
    const { error: pgError } = await supabaseAdmin.from('users').select('id').limit(1);
    if (pgError) throw pgError;

    await connectRedis();
    console.log("✅ Core Cloud services connected and validated.");
  } catch (err) {
    console.warn("âš ï¸ Service Startup Check Warning: " + err.message + " - Proceeding to allow partial boot.");
  }

  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  const server = http.createServer(app);
  
  const io = new SocketIOServer(server, { 
    cors: { 
      origin: (origin, cb) => cb(null, !origin || isAllowedOrigin(origin)),
      credentials: true
    } 
  });
  
  ioInstance = io;

  // Socket.IO authentication middleware
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token) return next(new Error('Authentication error'));
    try {
      const payload = verifyAccessToken(token);
      socket.user = { id: payload.sub, email: payload.email };
      return next();
    } catch (e) {
      supabaseAdmin.auth.getUser(token).then(({ data: { user }, error }) => {
        if (error || !user) return next(new Error('Authentication validation failed'));
        socket.user = { id: user.id, email: user.email };
        next();
      }).catch(() => next(new Error('Authentication validation exception')));
    }
  });

  io.on('connection', (socket) => {
    const userId = socket.user.id;
    socket.join(userId);

    (async () => {
      try {
        const contactIds = await getUserContacts(userId);
        const onlineContacts = [];
        if (contactIds.length > 0) {
          const values = await redisRest.mget(...contactIds.map(id => `presence:${id}`));
          contactIds.forEach((id, idx) => {
            if (values[idx] === 'online') onlineContacts.push({ userId: id, status: 'online' });
          });
        }

        socket.emit('presence.snapshot', { onlineUsers: onlineContacts, timestamp: Math.floor(Date.now() / 1000) });
        await redisRest.sadd(`sessions:${userId}`, socket.id);
        const sessionCount = await redisRest.scard(`sessions:${userId}`);
        
        await redisRest.set(`presence:${userId}`, 'online', { ex: 30 });
        if (sessionCount === 1) {
          emitPresence(io, { userId, status: 'online' });
        }
      } catch (err) { console.error('Socket init error:', err.message); }
    })();

    // Join room with Zod payload validation
    socket.on('join_room', async (payload) => {
      try {
        const result = joinRoomSchema.safeParse(payload);
        if (!result.success) {
          return socket.emit('error', { event: 'join_room', error: 'Malformed payload: ' + JSON.stringify(result.error.format()) });
        }
        const roomId = payload.roomId || payload.room_id;
        const targetRoom = roomId === 'general' ? 'da3c6d7d-5a9e-4e4f-bbfb-dc874e4c278a' : roomId;
        if (!(await getMembership(targetRoom, userId))) {
          return socket.emit('error', { event: 'join_room', error: 'Not a member of this room' });
        }
        await socket.join(targetRoom);
      } catch (err) { console.error('Socket join_room error:', err.message); }
    });

    // Mark messages as read via Socket.IO
    socket.on('mark_read', async (payload) => {
      try {
        let roomId = payload?.roomId || payload?.room_id;
        if (!roomId) return;
        if (roomId === 'general') roomId = 'da3c6d7d-5a9e-4e4f-bbfb-dc874e4c278a';
        if (!(await getMembership(roomId, userId))) return;
        const { db } = await connectToDatabase();
        const unreadMessages = await db.collection('messages').find({
          room_id: roomId,
          sender_id: { $ne: userId },
          status: { $ne: 'read' }
        }).toArray();
        if (unreadMessages.length === 0) return;
        const messageIds = unreadMessages.map(m => String(m._id));
        await db.collection('messages').updateMany(
          { room_id: roomId, sender_id: { $ne: userId }, status: { $ne: 'read' } },
          { $set: { status: 'read', read_at: new Date() } }
        );
        const readReceiptPayload = { messageIds, reader_id: userId, room_id: roomId, ts: Date.now() };
        broadcastToSSE(roomId, 'messages_read', readReceiptPayload);
        // Notify senders via Socket.IO
        const senderIds = [...new Set(unreadMessages.map(m => m.sender_id).filter(Boolean))];
        for (const senderId of senderIds) {
          if (senderId !== userId) io.to(senderId).emit('messages_read', readReceiptPayload);
        }
        io.to(roomId).emit('messages_read', readReceiptPayload);
      } catch (err) { console.error('Socket mark_read error:', err.message); }
    });

    // Send message with Zod payload validation & Redis rate limiting
    socket.on('send_message', async (message, ack) => {
      try {
        // Zod input validation
        const normalized = {
          roomId: message?.roomId || message?.room_id,
          body: message?.body || message?.content,
          clientMessageId: message?.clientMessageId || message?.client_message_id || message?.id,
          mediaUrl: message?.mediaUrl || message?.media_url || '',
          mediaType: message?.mediaType || message?.media_type || ''
        };
        const validation = socketSendMessageSchema.safeParse(normalized);
        if (!validation.success) {
          const errData = { success: false, error: 'Malformed payload: ' + JSON.stringify(validation.error.format()) };
          if (typeof ack === 'function') ack(errData);
          socket.emit('error', errData);
          return;
        }

        let roomId = normalized.roomId;
        const clientMessageId = normalized.clientMessageId;
        const body = normalized.body;
        const mediaUrl = normalized.mediaUrl;
        const mediaType = normalized.mediaType;

        if (roomId === 'general') roomId = 'da3c6d7d-5a9e-4e4f-bbfb-dc874e4c278a';

        const membership = await getMembership(roomId, userId);
        if (!membership || membership.is_muted) {
          const denied = { success: false, error: membership ? 'You are muted in this room' : 'Not a member of this room' };
          if (typeof ack === 'function') ack(denied);
          socket.emit('error', denied);
          return;
        }

        // Redis-based Rate Limiter: max 20 messages / 10s
        const rateLimitExceeded = await isRateLimited(userId);
        if (rateLimitExceeded) {
          const rateErr = { success: false, error: 'Rate limit exceeded: max 20 messages per 10 seconds' };
          if (typeof ack === 'function') ack(rateErr);
          socket.emit('error', rateErr);
          return;
        }

        const mongoDoc = await insertMessage({ room_id: roomId, sender_id: userId, body, media_url: mediaUrl, media_type: mediaType, status: 'sent' });

        const embeddingStr = isEncrypted(body) ? null : JSON.stringify(generateMockEmbedding(body));
        const { data: supabaseMessage, error: supabaseError } = await supabaseAdmin
          .from('messages')
          .insert({ room_id: roomId, sender_id: userId, content: body, media_url: mediaUrl || null, media_type: mediaType || null, embedding: embeddingStr })
          .select('id').single();

        if (supabaseError || !supabaseMessage) throw new Error(supabaseError?.message || 'Supabase structural insert rejected');

        const { db } = await connectToDatabase();
        await db.collection('messages').updateOne({ _id: mongoDoc._id }, { $set: { supabase_id: supabaseMessage.id } });

        const members = await getRoomMembers(roomId);

        // Check online members to set delivery status
        let initialStatus = 'sent';
        if (members.length > 0) {
          const values = await redisRest.mget(...members.map(id => `presence:${id}`)).catch(() => []);
          const hasOnlineRecipient = members.some((id, idx) => id !== userId && values[idx] === 'online');
          if (hasOnlineRecipient) initialStatus = 'delivered';
        }

        const ackData = { success: true, clientMessageId, status: initialStatus, messageId: String(mongoDoc._id) };
        if (typeof ack === 'function') ack(ackData);
        socket.emit('message_ack', ackData);

        const broadcastPayload = {
          _id: String(mongoDoc._id), clientMessageId, room_id: roomId, sender_id: userId,
          body, ts: Date.now(), status: initialStatus, media_url: mediaUrl || null,
          media_type: mediaType || null, supabase_id: supabaseMessage.id
        };

        for (const memberId of members) {
          if (memberId !== userId) io.to(memberId).emit('message', broadcastPayload);
        }
      } catch (err) {
        console.error('Socket send_message failure handling logic:', err.message);
        if (typeof ack === 'function') ack({ success: false, error: err.message });
      }
    });

    // Typing with Zod payload validation
    socket.on('typing', async (payload) => {
      try {
        const result = typingSchema.safeParse(payload);
        if (!result.success) {
          return socket.emit('error', { event: 'typing', error: 'Malformed payload: ' + JSON.stringify(result.error.format()) });
        }
        const roomId = payload.roomId || payload.room_id;
        const isTyping = payload.isTyping;
        const members = await getRoomMembers(roomId);
        if (members.includes(userId)) {
          socket.to(roomId).emit('typing.changed', { roomId, userId, isTyping });
        }
      } catch (err) {
        console.error('Socket typing error:', err.message);
      }
    });

    socket.on('disconnect', async () => {
      try {
        await redisRest.srem(`sessions:${userId}`, socket.id);
        const sessionCount = await redisRest.scard(`sessions:${userId}`);
        if (sessionCount <= 0) {
          await redisRest.del(`presence:${userId}`);
          const now = Math.floor(Date.now() / 1000);
          await redisRest.set(`last_seen:${userId}`, String(now));
          emitPresence(io, { userId, status: 'offline', lastSeen: now });
          await redisRest.del(`sessions:${userId}`);
        }
      } catch (e) { console.error('Disconnect parsing exception:', e); }
    });
  });

  // Raw WebSocket server implementation
  const wss = new WebSocketServer({ noServer: true });
  
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/socket.io')) return;
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (ws, request) => {
    ws.lastActivity = Date.now();
    ws.messageTimestamps = [];
    ws.socketId = Math.random().toString(36).substring(2) + Date.now();
    
    let isAuthenticated = false;
    let authFailed = false;
    let userId = null;
    const pendingMessages = [];

    const handleParsedMessage = (parsed) => {
      if (parsed.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    };

    ws.on('message', (data) => {
      ws.lastActivity = Date.now();
      
      const now = Date.now();
      ws.messageTimestamps = ws.messageTimestamps.filter(t => now - t < 60000);
      if (ws.messageTimestamps.length >= 50) {
        ws.send(JSON.stringify({ event: 'error', message: 'Rate limit exceeded' }));
        return;
      }
      ws.messageTimestamps.push(now);

      try {
        const parsed = JSON.parse(data.toString());
        // Zod payload validation for raw ws message
        const result = rawWsMessageSchema.safeParse(parsed);
        if (!result.success) {
          ws.send(JSON.stringify({ event: 'error', message: 'Malformed message payload: ' + JSON.stringify(result.error.format()) }));
          return;
        }

        if (!isAuthenticated) {
          if (authFailed) return;
          pendingMessages.push(parsed);
        } else {
          handleParsedMessage(parsed);
        }
      } catch (err) {
        ws.send(JSON.stringify({ event: 'error', message: 'Malformed JSON payload' }));
      }
    });

    ws.on('close', async () => {
      if (isAuthenticated && userId) {
        try {
          await redisRest.srem(`sessions:${userId}`, ws.socketId);
          const sessionCount = await redisRest.scard(`sessions:${userId}`);
          if (sessionCount <= 0) {
            await redisRest.del(`presence:${userId}`);
            const now = Math.floor(Date.now() / 1000);
            await redisRest.set(`last_seen:${userId}`, String(now));
            emitPresence(io, { userId, status: 'offline', lastSeen: now });
            await redisRest.del(`sessions:${userId}`);
          }
        } catch (err) {
          console.error(`Error handling close for user ${userId}:`, err.message);
        }
      }
    });

    ws.on('error', () => {
      ws.close();
    });

    // Run async authentication in the background
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    const token = url.searchParams.get('token');

    const authenticate = async () => {
      if (!token) throw new Error('Missing token');
      try {
        const payload = verifyAccessToken(token);
        return { id: payload.sub, email: payload.email };
      } catch (e) {
        const { data: { user: sbUser }, error } = await supabaseAdmin.auth.getUser(token);
        if (error || !sbUser) throw new Error('Invalid token');
        return { id: sbUser.id, email: sbUser.email };
      }
    };

    authenticate().then(async (user) => {
      isAuthenticated = true;
      userId = user.id;
      ws.userId = userId;

      // Update session/presence in Redis
      try {
        await redisRest.sadd(`sessions:${userId}`, ws.socketId);
        await redisRest.set(`presence:${userId}`, 'online', { ex: 30 });
        const sessionCount = await redisRest.scard(`sessions:${userId}`);
        if (sessionCount === 1) {
          emitPresence(io, { userId, status: 'online' });
        }
      } catch (err) {
        console.error(`Error updating presence for user ${userId}:`, err.message);
      }

      // Process any pending messages that arrived during auth
      while (pendingMessages.length > 0) {
        const msg = pendingMessages.shift();
        handleParsedMessage(msg);
      }
    }).catch((err) => {
      authFailed = true;
      ws.close(4001, 'Authentication error');
    });
  });

  const sweeperInterval = setInterval(() => {
    const now = Date.now();
    wss.clients.forEach((ws) => {
      if (now - ws.lastActivity > 30000) {
        console.log(`🧹 Sweeping stale raw WebSocket connection for user: ${ws.userId}`);
        ws.terminate();
      }
    });
  }, 5000);

  // Heartbeat presence updater loop
  const presenceInterval = setInterval(async () => {
    try {
      const activeUserIds = new Set();
      if (io && io.sockets && io.sockets.sockets) {
        for (const [_, socket] of io.sockets.sockets) {
          if (socket.user && socket.user.id) {
            activeUserIds.add(socket.user.id);
          }
        }
      }
      if (wss && wss.clients) {
        wss.clients.forEach((ws) => {
          if (ws.userId) {
            activeUserIds.add(ws.userId);
          }
        });
      }
      if (activeUserIds.size > 0) {
        for (const uId of activeUserIds) {
          await redisRest.set(`presence:${uId}`, 'online', { ex: 30 });
        }
      }
    } catch (err) {
      console.error('Error refreshing Redis presence in interval:', err.message);
    }
  }, 10000);

  // Parse Redis URI safely for BullMQ setup engine
  const redisUrl = process.env.REDIS_URL ? new URL(process.env.REDIS_URL) : null;
  const pushQueue = new Queue('pushNotifications', {
    connection: redisUrl ? {
      host: redisUrl.hostname,
      port: parseInt(redisUrl.port, 10) || 6379,
      username: redisUrl.username || undefined,
      password: redisUrl.password || undefined,
      tls: redisUrl.protocol === 'rediss:' ? {} : undefined,
      maxRetriesPerRequest: null
    } : { host: '127.0.0.1', port: 6379, maxRetriesPerRequest: null }
  });
  setPushQueue(pushQueue);

  webpush.setVapidDetails('mailto:admin@example.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);

  server.listen(PORT, () => {
    console.log(`SERVER_PORT=${server.address().port}`);
    console.log(`🚀 Unified Node Server Running on Port: ${server.address().port}`);
  });

  process.on('SIGTERM', async () => {
    clearInterval(sweeperInterval);
    clearInterval(presenceInterval);
    wss.close();
    await closeRedis();
    process.exit(0);
  });
}

if (!process.env.VERCEL) {
  startServer();
}

export default app;