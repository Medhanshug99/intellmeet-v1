import { useParams, useNavigate } from 'react-router-dom';

export default function MeetingSummary() {
  const { id } = useParams();
  const navigate = useNavigate();

  return (
    <div className="min-h-screen bg-background text-foreground p-6">
      <button onClick={() => navigate('/dashboard')} className="text-sm text-muted-foreground hover:text-foreground">
        Back to Dashboard
      </button>
      <h1 className="text-xl font-semibold mt-4">Meeting Summary ({id})</h1>
    </div>
  );
}
