import { useEffect, useState, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import io from 'socket.io-client';
import {
  ArrowLeft,
  Calendar,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  ChevronDown,
  ChevronUp,
  Sparkles,
  ListTodo,
  HelpCircle,
  ArrowRight,
  FileText,
  RefreshCw,
} from 'lucide-react';
import { api } from '../store/authStore';

const SOCKET_URL =
  import.meta.env.VITE_SOCKET_URL ||
  (import.meta.env.VITE_API_URL && !import.meta.env.VITE_API_URL.startsWith('/')
    ? import.meta.env.VITE_API_URL.replace(/\/api\/v\d+\/?$/, '')
    : import.meta.env.PROD
      ? 'https://intellmeet-v1.onrender.com'
      : 'http://localhost:5005');

const POLL_INTERVAL_MS = 5000;
const MAX_POLL_DURATION_MS = 10 * 60 * 1000;

function formatDuration(startedAt, endedAt) {
  if (!startedAt || !endedAt) return '—';
  const diffMs = new Date(endedAt).getTime() - new Date(startedAt).getTime();
  if (Number.isNaN(diffMs) || diffMs <= 0) return '—';
  const totalSec = Math.floor(diffMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins === 0) return `${secs}s`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function StatusBadge({ status }) {
  const s = (status || 'PENDING').toUpperCase();
  if (s === 'DRAFT' || s === 'PUBLISHED') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-500 border border-emerald-500/20">
        <CheckCircle2 className="h-3.5 w-3.5" />
        Ready
      </span>
    );
  }
  if (s === 'FAILED') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-red-500/10 text-red-500 border border-red-500/20">
        <AlertTriangle className="h-3.5 w-3.5" />
        Failed
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-500 border border-amber-500/20">
      <Loader2 className="h-3.5 w-3.5 animate-spin" />
      Processing
    </span>
  );
}

export default function MeetingSummary() {
  const { id: meetingId } = useParams();
  const navigate = useNavigate();

  const [meeting, setMeeting] = useState(null);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const pollStartRef = useRef(Date.now());

  const fetchSummary = useCallback(async () => {
    const res = await api.get(`/meetings/${meetingId}/summary`);
    const data = res.data?.data || null;
    setSummary(data);
    return data;
  }, [meetingId]);

  const fetchInitial = useCallback(async () => {
    try {
      setLoading(true);
      setError('');
      const [meetingRes, summaryData] = await Promise.all([
        api.get(`/meetings/${meetingId}`),
        fetchSummary(),
      ]);
      setMeeting(meetingRes.data?.data || null);
      if (summaryData) setSummary(summaryData);
    } catch (err) {
      setError(err.response?.data?.message || err.message || 'Failed to load meeting summary');
    } finally {
      setLoading(false);
    }
  }, [meetingId, fetchSummary]);

  useEffect(() => {
    pollStartRef.current = Date.now();
    fetchInitial();
  }, [fetchInitial]);

  // Poll every 5s while PENDING or PROCESSING, stop on DRAFT/PUBLISHED/FAILED or after 10 min
  useEffect(() => {
    const handleRetry = async () => {
    try {
      setRetrying(true);
      await api.post(`/meetings/${meetingId}/process-ai`, {
        transcript: summary?.transcript || '',
      });
      setSummary((prev) => ({ ...(prev || {}), status: 'PROCESSING', failureReason: null }));
      pollStartRef.current = Date.now();
      await fetchSummary();
    } catch (err) {
      setError(err.response?.data?.message || err.message || 'Retry failed');
    } finally {
      setRetrying(false);
    }
  };

  const statusUpper = (summary?.status || 'PENDING').toUpperCase();
    const isTerminal = statusUpper === 'DRAFT' || statusUpper === 'PUBLISHED' || statusUpper === 'FAILED';
    if (isTerminal) return undefined;

    const timer = setInterval(async () => {
      if (Date.now() - pollStartRef.current >= MAX_POLL_DURATION_MS) {
        clearInterval(timer);
        return;
      }
      try {
        await fetchSummary();
      } catch (_) {
        // Keep polling on transient network errors until timeout
      }
    }, POLL_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [summary?.status, fetchSummary]);

  // Listen for summary-status Socket.IO event if available
  useEffect(() => {
    let socket;
    try {
      socket = io(SOCKET_URL, { withCredentials: true, transports: ['websocket', 'polling'] });
      socket.on('connect', () => {
        socket.emit('host-joined', { meetingId });
      });
      socket.on('summary-status', (payload) => {
        if (payload && String(payload.meetingId) === String(meetingId)) {
          fetchSummary().catch(() => {});
        }
      });
    } catch (_) {
      // Socket optional; polling handles updates
    }
    return () => {
      if (socket) socket.disconnect();
    };
  }, [meetingId, fetchSummary]);

  const handleRetry = async () => {
    try {
      setRetrying(true);
      await api.post(`/meetings/${meetingId}/process-ai`, {
        transcript: summary?.transcript || '',
      });
      setSummary((prev) => ({ ...(prev || {}), status: 'PROCESSING', failureReason: null }));
      pollStartRef.current = Date.now();
      await fetchSummary();
    } catch (err) {
      setError(err.response?.data?.message || err.message || 'Retry failed');
    } finally {
      setRetrying(false);
    }
  };

  const statusUpper = (summary?.status || 'PENDING').toUpperCase();
  const isProcessing = statusUpper === 'PENDING' || statusUpper === 'PROCESSING';
  const isFailed = statusUpper === 'FAILED';
  const isReady = statusUpper === 'DRAFT' || statusUpper === 'PUBLISHED';

  const meetingDate = meeting?.startedAt || meeting?.scheduledAt || meeting?.createdAt;
  const durationLabel = formatDuration(meeting?.startedAt, meeting?.endedAt);
  const tasks = summary?.tasks || meeting?.tasks || [];

  if (loading) {
    return (
      <div className="min-h-screen bg-background text-foreground flex items-center justify-center">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading meeting summary...
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen bg-background text-foreground p-6 max-w-4xl mx-auto">
        <button
          onClick={() => navigate('/dashboard')}
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-6"
        >
          <ArrowLeft className="h-4 w-4" /> Back to Dashboard
        </button>
        <div className="rounded-xl border border-red-500/20 bg-red-500/10 p-6 text-red-400">
          <p className="font-medium">{error}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 space-y-6">
        <div className="flex items-center justify-between gap-4">
          <button
            onClick={() => navigate('/dashboard')}
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            <ArrowLeft className="h-4 w-4" /> Back to Dashboard
          </button>
          <StatusBadge status={summary?.status} />
        </div>

        {/* Header */}
        <div className="rounded-xl border border-border bg-card p-6 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <h1 className="text-2xl font-bold tracking-tight">{meeting?.title || 'Meeting Summary'}</h1>
            {summary?.sentiment && isReady && (
              <span className="px-2.5 py-1 rounded-md text-xs font-medium bg-muted text-muted-foreground capitalize">
                Sentiment: {summary.sentiment}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <Calendar className="h-3.5 w-3.5" />
              {meetingDate
                ? new Date(meetingDate).toLocaleString(undefined, {
                    weekday: 'short',
                    month: 'short',
                    day: 'numeric',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })
                : '—'}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Clock className="h-3.5 w-3.5" />
              Duration: {durationLabel}
            </span>
          </div>
        </div>

        {/* Processing banner */}
        {isProcessing && (
          <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-5 flex items-center gap-3">
            <Sparkles className="h-5 w-5 text-amber-500 animate-pulse shrink-0" />
            <div>
              <p className="text-sm font-medium text-foreground">Summary is being generated</p>
              <p className="text-xs text-muted-foreground">
                This page updates automatically when the AI analysis finishes.
              </p>
            </div>
          </div>
        )}

        {/* Failed banner */}
        {isFailed && (
          <div className="rounded-xl border border-red-500/20 bg-red-500/10 p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <p className="text-sm font-semibold text-red-400">Summary generation failed</p>
              <p className="text-xs text-red-300/90">
                {summary?.failureReason || 'An unexpected error occurred while processing this meeting.'}
              </p>
            </div>
            <button
              type="button"
              onClick={handleRetry}
              disabled={retrying}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-red-500/20 text-red-200 hover:bg-red-500/30 border border-red-500/30 transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${retrying ? 'animate-spin' : ''}`} />
              {retrying ? 'Retrying...' : 'Retry'}
            </button>
          </div>
        )}

        {/* Ready content */}
        {isReady && (
          <div className="space-y-5">
            <div className="rounded-xl border border-border bg-card p-6 space-y-2">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">Overview</h2>
              <p className="text-sm leading-relaxed text-foreground whitespace-pre-wrap">
                {summary?.overview || 'No overview available.'}
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div className="rounded-xl border border-border bg-card p-5 space-y-2">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">Key Decisions</h2>
                {summary?.keyDecisions?.length ? (
                  <ul className="list-disc pl-5 space-y-1.5 text-sm">
                    {summary.keyDecisions.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">None recorded.</p>
                )}
              </div>

              <div className="rounded-xl border border-border bg-card p-5 space-y-2">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">Blockers & Risks</h2>
                {summary?.blockers?.length ? (
                  <ul className="list-disc pl-5 space-y-1.5 text-sm text-red-400">
                    {summary.blockers.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">No blockers identified.</p>
                )}
              </div>

              <div className="rounded-xl border border-border bg-card p-5 space-y-2">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <HelpCircle className="h-3.5 w-3.5" /> Open Questions
                </h2>
                {summary?.openQuestions?.length ? (
                  <ul className="list-disc pl-5 space-y-1.5 text-sm">
                    {summary.openQuestions.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">None recorded.</p>
                )}
              </div>

              <div className="rounded-xl border border-border bg-card p-5 space-y-2">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <ArrowRight className="h-3.5 w-3.5" /> Follow-ups
                </h2>
                {summary?.followUps?.length ? (
                  <ul className="list-disc pl-5 space-y-1.5 text-sm">
                    {summary.followUps.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">None recorded.</p>
                )}
              </div>
            </div>

            {/* Tasks */}
            <div className="rounded-xl border border-border bg-card p-6 space-y-3">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                <ListTodo className="h-4 w-4" /> Action Items ({tasks.length})
              </h2>
              {tasks.length > 0 ? (
                <div className="divide-y divide-border">
                  {tasks.map((task, idx) => {
                    const owner = task.assigneeId?.displayName || task.assigneeId?.name || task.ownerName || 'Unassigned';
                    const priority = (task.priority || 'MEDIUM').toUpperCase();
                    const priorityClass =
                      priority === 'HIGH'
                        ? 'bg-red-500/10 text-red-400 border-red-500/20'
                        : priority === 'LOW'
                          ? 'bg-muted text-muted-foreground border-border'
                          : 'bg-amber-500/10 text-amber-400 border-amber-500/20';

                    return (
                      <div key={task.id || task._id || idx} className="py-3 flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-sm font-medium text-foreground">{task.title}</p>
                          <p className="text-xs text-muted-foreground mt-0.5">Owner: {owner}</p>
                        </div>
                        <span className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${priorityClass}`}>
                          {priority}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">No action items extracted.</p>
              )}
            </div>
          </div>
        )}

        {/* Collapsible Transcript */}
        <div className="rounded-xl border border-border bg-card overflow-hidden">
          <button
            type="button"
            onClick={() => setTranscriptOpen((prev) => !prev)}
            className="w-full px-6 py-4 flex items-center justify-between text-left hover:bg-muted/30 transition-colors"
          >
            <span className="text-sm font-semibold flex items-center gap-2">
              <FileText className="h-4 w-4 text-muted-foreground" />
              Meeting Transcript
            </span>
            {transcriptOpen ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
          </button>
          {transcriptOpen && (
            <div className="px-6 pb-6 pt-2 border-t border-border">
              {summary?.transcript ? (
                <pre className="text-xs text-muted-foreground whitespace-pre-wrap font-sans leading-relaxed max-h-96 overflow-y-auto">
                  {summary.transcript}
                </pre>
              ) : (
                <p className="text-xs text-muted-foreground">No transcript stored for this meeting.</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
