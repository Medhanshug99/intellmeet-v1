const mongoose = require('mongoose');

const aiSummarySchema = new mongoose.Schema({
  meetingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Meeting',
    required: true,
    unique: true,
  },
  status: {
    type: String,
    enum: ['PENDING', 'PROCESSING', 'DRAFT', 'PUBLISHED', 'FAILED'],
    default: 'PENDING',
  },
  failureReason: {
    type: String,
    default: null,
  },
  attempts: {
    type: Number,
    default: 0,
  },
  processingMs: {
    type: Number,
    default: null,
  },
  chunkCount: {
    type: Number,
    default: null,
  },
  model: {
    type: String,
    default: null,
  },
  transcript: {
    type: String,
    default: null,
  },
  overview: String,
  keyDecisions: [String],
  blockers: [String],
  openQuestions: [String],
  followUps: [String],
  sentiment: String,
  editHistory: [{
    editedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    editedAt: Date,
    snapshot: mongoose.Schema.Types.Mixed,
  }],
  publishedAt: Date,
  publishedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  },
}, { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } });

module.exports = mongoose.model('AiSummary', aiSummarySchema);
