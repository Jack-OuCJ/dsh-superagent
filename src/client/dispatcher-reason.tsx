import { inlines, type Inline } from './markdown.ts'
import type { T } from './text.ts'
import { Inlines } from './widgets.tsx'

type Props = { text: string; t: T; expanded: boolean; toggle: () => void }

type ReasonPart = Inline & { strong?: boolean }

// Count rendered labels, not URLs. Omit the hidden nodes so their links cannot take focus.
function preview(parts: ReasonPart[]): ReasonPart[] | undefined {
  const visible: ReasonPart[] = []
  let remaining = 60
  let lines = 1
  for (const part of parts) {
    let text = ''
    for (const char of part.text) {
      if (char === '\n') lines++
      if (!remaining || lines > 3) {
        if (text) visible.push({ ...part, text })
        return visible
      }
      remaining--
      text += char
    }
    visible.push(part)
  }
}

export function DispatcherReason({ text, t, expanded, toggle }: Props) {
  const parts = inlines(text).flatMap<ReasonPart>(part => part.kind === 'bold'
    ? inlines(part.text).map(child => ({ ...child, strong: true })) : [part])
  const short = preview(parts)
  const visible = short && !expanded ? short : parts
  return <>
    <p className="dt-dispatch-reason">
      {visible.map((part, index) => part.strong
        ? <strong key={index}><Inlines parts={[part]} /></strong>
        : <Inlines key={index} parts={[part]} />)}
      {short && !expanded && '…'}
    </p>
    {short && <button type="button" className="dt-dispatch-more" aria-expanded={expanded} onClick={toggle}>
      {expanded ? t('collapse') : t('expand')}
    </button>}
  </>
}
