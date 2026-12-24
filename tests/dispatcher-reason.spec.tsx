// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { DispatcherReason } from '../src/client/dispatcher-reason.tsx'
import { zh } from '../src/client/locales.ts'
import { translator } from './fixtures/panel.tsx'

function reason(text: string) {
  const view = document.createElement('div')
  const root = createRoot(view)
  const toggle = vi.fn()
  const render = (expanded: boolean) => act(() => {
    root.render(<DispatcherReason text={text} t={translator(zh)} expanded={expanded} toggle={toggle} />)
  })
  render(false)
  onTestFinished(() => { act(() => root.unmount()) })
  return { view, toggle, render }
}

it('shows a short question with a linked PR title, line break and code without interpreting HTML or unsafe links', () => {
  const url = `https://example.org/${'report'.repeat(40)}/pull/43`
  const { view, toggle } = reason(`[PR #43](${url})\n确认 \`v2.1\`？<img onerror=x>[x](javascript:x)[y](data:x)`)
  expect(view.querySelectorAll('a')).toHaveLength(1)
  const link = view.querySelector('a')!
  expect(link.href).toBe(url)
  expect(link.textContent).toBe('PR #43')
  expect(link.target).toBe('_blank')
  expect(link.relList.contains('noopener')).toBe(true)
  expect(view.textContent).toContain('PR #43\n确认 v2.1？<img onerror=x>')
  expect(view.querySelector('code')?.textContent).toBe('v2.1')
  expect(view.querySelector('img, button')).toBeNull()
  link.click()
  expect(toggle).not.toHaveBeenCalled()
})

it('renders links and code inside bold questions and counts only visible text for the preview', () => {
  const url = 'https://github.com/acme/repo/pull/43'
  const { view } = reason(`**[PR #43](${url})**\n**包含 \`code\` 的段落** **<img>[x](javascript:x)**`)
  expect(view.querySelector('strong a')?.getAttribute('href')).toBe(url)
  expect(view.querySelector('strong code')?.textContent).toBe('code')
  expect(view.textContent).toBe('PR #43\n包含 code 的段落 <img>[x](javascript:x)')
  expect(view.querySelectorAll('a')).toHaveLength(1)
  expect(view.querySelector('img, button')).toBeNull()
})

it('previews continuous text without breaking link destinations or tabbing into hidden links', () => {
  const url = 'https://example.org/pull/43'
  const prefix = '请确认'.repeat(18)
  const title = 'PR #43 预览版本及分组方案'
  const rest = '需要确认时区。'.repeat(8)
  const { view, render, toggle } = reason(`${prefix}[${title}](${url})${rest}[详情](https://example.org/details)`)
  expect(view.querySelector('button')?.textContent).toBe('展开全文')
  expect(view.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
  expect(view.querySelectorAll('a')).toHaveLength(1)
  expect(view.querySelector('a')?.href).toBe(url)
  expect(view.textContent).not.toContain(rest)
  view.querySelector('button')!.click()
  expect(toggle).toHaveBeenCalledOnce()
  render(true)
  expect(view.querySelector('p')?.textContent).toBe(prefix + title + rest + '详情')
  expect(view.querySelectorAll('a')).toHaveLength(2)
  expect(view.querySelector('button')?.textContent).toBe('收起')
  expect(view.querySelector('button')?.getAttribute('aria-expanded')).toBe('true')
  view.querySelector('button')!.click()
  expect(toggle).toHaveBeenCalledTimes(2)
  render(false)
  expect(view.querySelectorAll('a')).toHaveLength(1)
})

it('limits explicit line breaks even when the message has few characters', () => {
  const { view, render } = reason('日期\n分组\n时区\n[更多](https://example.org)')
  expect(view.querySelector('p')?.textContent).toBe('日期\n分组\n时区…')
  expect(view.querySelector('a')).toBeNull()
  render(true)
  expect(view.querySelector('p')?.textContent).toBe('日期\n分组\n时区\n更多')
})
