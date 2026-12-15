import { expect, it } from 'vitest'
import { parseReviewIntent, parseReviewRevocation } from '../src/sources/review-intent.ts'

const parse = (text: string) => parseReviewIntent(text, 42, 'Jack-OuCJ/widgets')

it.each([
  ['确认合并 #42', { merge: true }],
  ['confirm merge #42', { merge: true }],
  ['确认合并 #42 并部署到测试环境', { merge: true, deploy: '测试环境' }],
  ['确认合并 #42；合并后部署到测试环境', { merge: true, deploy: '测试环境' }],
  ['确认合并 #42 并部署', { merge: true, deploy: '' }],
  ['确认合并 #42，不部署', { merge: true, revoke: 'deploy' }],
  ['#42 我自己合并；合并后部署到测试环境', { merge: false, deploy: '测试环境' }],
  ['#42 合并后部署到测试环境', { merge: false, deploy: '测试环境' }],
  ['部署 #42 到测试环境', { merge: false, deploy: '测试环境' }],
  ['confirm merge Jack-OuCJ/Widgets#42 and deploy to staging', { qualified: true, merge: true, deploy: 'staging' }],
] as const)('reads the entire original reply: %s', (text, intent) => {
  expect(parse(text)).toStrictEqual({ qualified: false, ...intent })
})

it.each([
  ['撤销合并确认 #42', 'merge'], ['#42 不要合并', 'merge'], ['取消部署 #42', 'deploy'],
  ['#42 撤销部署授权', 'deploy'], ['撤销合并和部署 #42', 'both'], ['撤销部署', 'deploy'], ['不合并', 'merge'],
] as const)('distinguishes explicit withdrawals: %s', (text, revoke) => {
  const intent = text.includes('#') ? parse(text) : parseReviewRevocation(text)
  expect(intent).toStrictEqual({ qualified: false, merge: false, revoke })
})

it.each([
  '他问我能否说『确认合并 #42 并部署』', '等我再次同意再合并 #42 并部署', '确认合并 #42 并部署吗？',
  '确认合并 #42 如果检查通过就部署', '“确认合并 #42”', '确认合并 #42 并部署到测试环境；不要合并',
  '确认合并 #42 并部署到测试环境或生产环境', '确认合并 #42；合并后部署 #43', '确认合并 #420',
  '确认合并 Jack-OuCJ/docs#42', '确认合并 #42\n> 然后部署', '部署到测试环境', 'merge #42',
  '确认合并 #42 并部署到生产吗', '确认合并 #42 并部署到staging后再说', '确认合并 #42 并部署到...',
])('does not infer permission from %s', text => {
  expect(parse(text)).toBeUndefined()
})
