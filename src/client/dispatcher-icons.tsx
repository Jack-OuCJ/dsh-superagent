// DSH ui-primitives pin-outline / pin-fill and check-circle-fill (MIT, see licenses/DSH.txt).
export function PinIcon({ pinned }: { pinned: boolean }) {
  return <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <path stroke="currentColor" strokeLinejoin="round" strokeWidth="1.3" fill={pinned ? 'currentColor' : 'none'}
      d="M9.96976 1.70572L13.1554 3.93629L10.9019 8.12317L11.5158 11.605L10.7192 12.7427L2.52767 7.00693L3.3243 5.86922L6.80612 5.25528L9.96976 1.70572Z" />
    <path fill="currentColor" d="M6.05285 9.47511C6.27284 9.16094 6.70586 9.08458 7.02003 9.30457C7.3342 9.52455 7.41055 9.95757 7.19057 10.2717L3.98587 14.4708L3.21223 13.9291L6.05285 9.47511Z" />
  </svg>
}

export function ActivityIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none"
    stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
    <path d="M1.5 8H5L7 2.5L10 13.5L12 8H14.5" />
  </svg>
}

export function StepIcon({ status }: { status: 'completed' | 'in_progress' | 'pending' }) {
  if (status === 'completed') return <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="6.5" fill="currentColor" />
    <path d="M4.5 8L7 10.5L11.5 6" stroke="#fff" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.3" fill="none" />
  </svg>
  // Lucide Static 0.468.0 circle-dot / circle (ISC, see licenses/Lucide.txt), with an enlarged center.
  const current = status === 'in_progress'
  const size = current ? 16 : 13
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" fill="none" />
    {current && <circle cx="12" cy="12" r="4" fill="currentColor" />}
  </svg>
}

// StateDot's two circles, with a determinate arc rather than a rotating spinner.
export function ProgressRing({ done, total }: { done: number; total: number }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" strokeWidth="3.3" aria-hidden="true">
    <g transform="rotate(-90 12 12)">
      <circle cx="12" cy="12" r="9.5" stroke="var(--dt-track)" />
      {done > 0 && <circle cx="12" cy="12" r="9.5" pathLength="100" stroke="var(--dt-accent)" strokeLinecap="round"
        strokeDasharray={`${done * 100 / total} 100`} />}
    </g>
    {done === total && <path d="M7.5 12l3 3 6-6" stroke="var(--dt-accent)" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />}
  </svg>
}
