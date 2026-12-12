/** Editable catalog choice. Searching never writes a partial provider/model into the settings draft. */
import { useLayoutEffect, useRef, useState } from 'react'
import { Icon, Input } from './controls.tsx'
import { usePanel } from './provider.tsx'

interface Choice { id: string; name: string }
export function ModelChoice({ id, listId, label, reset, placeholder = reset, value, options, onChange }: {
  id?: string; listId: string; label: string; reset: string; placeholder?: string; value: string; options: readonly Choice[]
  onChange: (id: string) => void
}) {
  const { t } = usePanel()
  const [query, setQuery] = useState<string>()
  const [active, setActive] = useState(-1)
  const [above, setAbove] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const open = query !== undefined
  const text = query?.trim() ?? '', needle = text.toLowerCase()
  const choices = needle ? options.filter(option => option.id.toLowerCase().includes(needle) || option.name.toLowerCase().includes(needle))
    : [...options]
  // Prefer an exact ID over a longer model ID that also contains the search term.
  const exact = text ? choices.findIndex(option => option.id === text) : -1
  if (exact > 0) choices.unshift(...choices.splice(exact, 1))
  // The catalog is advisory: a provider may resolve an ID it didn't advertise.
  const matches = choices.length
  if (!text) choices.push({ id: '', name: reset })
  else if (exact < 0) choices.push({ id: text, name: t('modelUseId', { id: text }) })
  const show = (input: HTMLInputElement) => {
    if (open) return
    const bounds = input.getBoundingClientRect(), page = input.closest('.dt-page')?.getBoundingClientRect()
    const below = (page?.bottom ?? window.innerHeight) - bounds.bottom
    setAbove(below < 260 && bounds.top - (page?.top ?? 0) > below)
    setQuery('')
    setActive(-1)
  }
  const choose = (next: string) => {
    if (!next || next !== value) onChange(next)
    setQuery(undefined)
  }
  useLayoutEffect(() => {
    const input = root.current?.querySelector('input')
    if (!open && input && document.activeElement === input) input.select()
    if (open) root.current?.querySelector('[data-active]')?.scrollIntoView?.({ block: 'nearest' })
  }, [open, active, query])
  return <div className="dt-model-choice" ref={root}>
    <Input id={id} role="combobox" autoComplete="off" spellCheck={false} aria-autocomplete="list" aria-expanded={open}
      aria-controls={open ? listId : undefined} aria-activedescendant={open && choices[active] ? `${listId}-${active}` : undefined}
      placeholder={open ? t('modelSearch') : placeholder} value={query ?? value}
      onFocus={event => show(event.currentTarget)} onClick={event => show(event.currentTarget)} onBlur={() => setQuery(undefined)}
      onChange={event => { setQuery(event.target.value); setActive(event.target.value.trim() ? 0 : -1) }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          show(event.currentTarget)
          const index = open ? active : -1
          setActive(event.key === 'ArrowDown' ? (index + 1) % choices.length : index <= 0 ? choices.length - 1 : index - 1)
        } else if (open && event.key === 'Enter') {
          event.preventDefault()
          if (choices[active]) choose(choices[active].id)
        } else if (open && event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          setQuery(undefined)
        }
      }} />
    <Icon name={open ? 'search' : 'chevron-down'} size={14} />
    {open && <div role="listbox" id={listId} aria-label={label} className="dt-model-list" data-above={above || undefined}
      onMouseDown={event => event.preventDefault()}>
      {choices.map((option, index) => <div role="option" id={`${listId}-${index}`} key={option.id} aria-selected={option.id === value}
        data-active={index === active || undefined} onClick={() => choose(option.id)}>
        {option.name}{option.id && index < matches && option.name !== option.id && <small>{option.id}</small>}
      </div>)}
    </div>}
  </div>
}
