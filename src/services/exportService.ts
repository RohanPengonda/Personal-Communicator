import type { Session } from '../types';
import { API_BASE } from './api';

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function exportTranscript(session: Session) {
  const lines = [
    `${session.modeLabel} — ${new Date(session.timestamp).toLocaleString()}`,
    `Score: ${session.score.toFixed(1)}/10`,
    `Prompt: ${session.contextPrompt}`,
    `Feedback source: ${session.evaluationSource === 'AI' ? 'AI' : 'Local mock'}`,
    '',
    'TRANSCRIPT',
    session.transcript,
    ''
  ];

  if (session.interviewQa?.length) {
    lines.push('INTERVIEW Q&A');
    session.interviewQa.forEach((item, index) => {
      lines.push(`${index + 1}. ${item.question}`);
      lines.push(`Your answer: ${item.answer}`);
      lines.push(`Verdict: ${item.verdict} · Score: ${item.score.toFixed(1)}/10`);
      lines.push(`Feedback: ${item.feedback}`);
      lines.push(`Strong answer: ${item.modelAnswer}`);
      if (item.sources?.length) {
        lines.push('Sources:');
        item.sources.forEach((source) => lines.push(`- ${source.title} — ${source.uri}`));
      }
      lines.push('');
    });
  }

  if (session.replays.length > 0) {
    lines.push('COACHING MARKERS');
    session.replays.forEach((marker) => {
      const time = `${Math.floor(marker.timestampSeconds / 60).toString().padStart(2, '0')}:${Math.round(marker.timestampSeconds % 60).toString().padStart(2, '0')}`;
      lines.push(`[${time}] ${marker.label}: ${marker.advice}`);
    });
    lines.push('');
  }

  lines.push('ONE THING TO PRACTICE', session.oneThingToPractice);
  triggerDownload(new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }), `${session.id}-transcript.txt`);
}

export function exportSessionJson(session: Session) {
  triggerDownload(
    new Blob([JSON.stringify(session, null, 2)], { type: 'application/json' }),
    `${session.id}.json`
  );
}

// Let the browser stream the file from the server's Content-Disposition
// response instead of fetching the whole recording into JS memory.
export function exportRecording(session: Session) {
  if (!session.mediaUrl) return;
  const link = document.createElement('a');
  link.href = `${API_BASE}/recordings/${encodeURIComponent(session.id)}/download`;
  link.download = session.id;
  document.body.appendChild(link);
  link.click();
  link.remove();
}
