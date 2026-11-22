import express from 'express';
import { createServer } from 'http';
import dotenv from 'dotenv';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import path from 'path';
import { connectDatabase } from './config/database.js';
import { initializeSocket } from './config/socket.js';

// Load env vars
dotenv.config();

// Import jobs
import { initializeStatusUpdateJob } from './jobs/updateMembershipStatus.js';
import { initializeReminderJob } from './jobs/membershipReminders.js';
import { initializeWtnSyncJob } from './jobs/wtnSync.js';

// Create uploads directory if it doesn't exist
const uploadsDir = process.env.UPLOAD_PATH || './uploads';
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
  console.log(`Created uploads directory: ${uploadsDir}`);
}

// Import routes
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import playerRoutes from './routes/players.js';
import clubRoutes from './routes/clubs.js';
import tournamentRoutes from './routes/tournaments.js';
import newsRoutes from './routes/news.js';
import rankingRoutes from './routes/rankings.js';
import paymentRoutes from './routes/payments.js';
import membershipPaymentRoutes from './routes/membershipPayments.js';
import settingsRoutes from './routes/settings.js';
import uploadRoutes from './routes/upload.js';
import galleryRoutes from './routes/gallery.js';
import coachRoutes from './routes/coaches.js';
import coachListingRoutes from './routes/coachListings.js';
import flutterwaveRoutes from './routes/flutterwave.js';
import lencoPaymentRoutes from './routes/lencoPayments.js';
import leagueRoutes from './routes/leagues.js';
import executiveMemberRoutes from './routes/executiveMembers.js';
import affiliationRoutes from './routes/affiliations.js';
import aboutContentRoutes from './routes/aboutContent.js';
import statsRoutes from './routes/stats.js';
import contactRoutes from './routes/contact.js';
import calendarRoutes from './routes/calendar.js';
import membershipRoutes from './routes/membership.js';
import playerRegistrationRoutes from './routes/playerRegistration.js';
import documentUploadRoutes from './routes/documentUpload.js';
import liveMatchRoutes from './routes/liveMatches.js';
import commentRoutes from './routes/comments.js';
import wtnRoutes from './routes/wtn.js';


// Initialize app
const app = express();

// Trust proxy - Required for Render, Heroku, and other platforms behind reverse proxies
// This allows express-rate-limit to correctly identify users by IP
app.set('trust proxy', 1);

// Connect to database
connectDatabase();

// Security middleware
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      "img-src": ["'self'", "data:", "http://localhost:5000", "http://localhost:5173"],
    },
  },
}));

// Health check route - must be before rate limiter so Render's poller never gets 429'd
app.get('/api/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Server is running',
    timestamp: new Date().toISOString()
  });
});

// Rate limiting
const limiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 100 // limit each IP to 100 requests per windowMs
});
app.use('/api/', limiter);

// Higher rate limit for live scoring (rapid point-by-point updates)
const liveMatchLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 300 // 300 requests per minute for scoring
});
app.use('/api/live-matches', liveMatchLimiter);

// CORS
const allowedOrigins = [
  'http://localhost:5173',
  'https://zambia-tennis-association.vercel.app',
  'https://zambia-tennis-association-gq8i.vercel.app',
  'https://www.zambiatennis.com',
  'https://zambiatennis.com',
  process.env.CLIENT_URL
].filter(Boolean);

app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps or curl requests)
    if (!origin) return callback(null, true);

    // Check if origin is in allowed list or matches Vercel preview deployments
    if (allowedOrigins.includes(origin) || origin.endsWith('.vercel.app')) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));

// Body parser
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Logging
if (process.env.NODE_ENV === 'development') {
  app.use(morgan('dev'));
}

// Serve static files
app.use('/uploads', express.static('uploads'));

// Mount routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/players', playerRoutes);
app.use('/api/clubs', clubRoutes);
app.use('/api/tournaments', tournamentRoutes);
app.use('/api/news', newsRoutes);
app.use('/api/rankings', rankingRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/membership-payments', membershipPaymentRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/gallery', galleryRoutes);
app.use('/api/coaches', coachRoutes);
app.use('/api/coach-listings', coachListingRoutes);
app.use('/api/flutterwave', flutterwaveRoutes);
app.use('/api/lenco', lencoPaymentRoutes);
app.use('/api/leagues', leagueRoutes);
app.use('/api/executive-members', executiveMemberRoutes);
app.use('/api/affiliations', affiliationRoutes);
app.use('/api/about-content', aboutContentRoutes);
app.use('/api/stats', statsRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/calendar', calendarRoutes);
app.use('/api/membership', membershipRoutes);
app.use('/api/player-registration', playerRegistrationRoutes);
app.use('/api/comments', commentRoutes);
app.use('/api/upload/document', documentUploadRoutes);
app.use('/api/live-matches', liveMatchRoutes);
app.use('/api/wtn', wtnRoutes);


// Error handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Server Error'
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'Route not found'
  });
});

const PORT = process.env.PORT || 5000;

// Create HTTP server and initialize Socket.io
const httpServer = createServer(app);
const io = initializeSocket(httpServer, allowedOrigins);
app.locals.io = io;

const server = httpServer.listen(PORT, async () => {
  console.log(`Server running in ${process.env.NODE_ENV} mode on port ${PORT}`);

  // Initialize automated membership status update job
  try {
    await initializeStatusUpdateJob();
  } catch (error) {
    console.error('Failed to initialize status update job:', error);
  }

  // Initialize membership expiry reminder job
  try {
    initializeReminderJob();
  } catch (error) {
    console.error('Failed to initialize reminder job:', error);
  }

  // World Tennis Number sync (no-op unless WTN_ENABLED=true)
  try {
    initializeWtnSyncJob();
  } catch (error) {
    console.error('Failed to initialize WTN sync job:', error);
  }
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (err, promise) => {
  console.log(`Error: ${err.message}`);
  server.close(() => process.exit(1));
});

export default app;
