import mongoose from 'mongoose';

/**
 * Work waiting to be sent to World Tennis.
 *
 * Items only record WHAT to send; the worker rebuilds the payload from the
 * database at send time, so the newest data always goes. `payloadHash`
 * remembers the last payload sent so unchanged records aren't re-sent.
 *
 *   kind 'person'   key = ZPIN,                     ref = User id
 *   kind 'category' key = <tournamentId>:<catId>,   ref = Tournament id (all its matches)
 */
const wtnSyncItemSchema = new mongoose.Schema({
  kind: { type: String, enum: ['person', 'category'], required: true },
  key: { type: String, required: true },
  ref: { type: mongoose.Schema.Types.ObjectId, required: true },
  label: String,                       // human-readable, for the admin screen
  status: { type: String, enum: ['pending', 'sent', 'failed'], default: 'pending', index: true },
  attempts: { type: Number, default: 0 },
  nextAttemptAt: { type: Date, default: Date.now },
  lastError: String,
  payloadHash: String,
  sentAt: Date,
  sentCount: Number,                   // matches sent for a category
  skippedCount: Number,
}, { timestamps: true });

wtnSyncItemSchema.index({ kind: 1, key: 1 }, { unique: true });

/** Small key/value store for sync bookkeeping (e.g. when ratings were last pulled). */
const wtnStateSchema = new mongoose.Schema({
  _id: String,
  value: mongoose.Schema.Types.Mixed,
}, { timestamps: true });

export const WtnState = mongoose.model('WtnState', wtnStateSchema);
export default mongoose.model('WtnSyncItem', wtnSyncItemSchema);
