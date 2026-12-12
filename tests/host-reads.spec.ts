import { expect, it, vi } from 'vitest'
import { readResource, type ResourceHost } from '../src/app/resources.ts'

function fixture() {
  const catalog = { default: { provider: 'p', model: 'm' }, routableProviders: ['p'], failures: [],
    groups: [{ id: 'p', name: 'Provider', models: [{ id: 'm', name: 'Model', speeds: ['standard'] }] }] }
  const events = [
    { type: 'turn/start' },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'request' }] } },
    { type: 'request/header' },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [
      { type: 'reasoning', text: 'private' }, { type: 'text', text: 'reply' },
    ] } } },
  ]
  const modelController = { catalog: vi.fn(async () => catalog) }
  const sessionQuery = { readSession: vi.fn(async (_id: string) => ({ events })) }
  const services = new Map<string, unknown>([['modelController', modelController], ['sessionQuery', sessionQuery]])
  const legacy = { modelCatalog: vi.fn(async () => catalog), inspect: vi.fn(async () => ({ events })) }
  const host = { masterId: 'master', settings: {}, context: { get: (name: string) => services.get(name), sessionController: legacy },
    store: { tickets: { get: () => ({}) }, settings: () => ({ eval: { model: null }, executor: { model: null } }) } } as unknown as ResourceHost
  const read = (name: string, worker?: string) => readResource(host, name, 0, undefined, worker)
  return { read, modelController, sessionQuery, legacy, services, catalog }
}

it('uses the current model service when mounted and the legacy controller only in its absence', async () => {
  const { read, modelController, legacy, services, catalog } = fixture()
  expect(await read('models')).toMatchObject({ default: catalog.default, providers: [{ id: 'p', count: 1 }] })
  expect(await read('models/p')).toEqual({ items: catalog.groups[0]!.models, next_offset: null })
  modelController.catalog.mockRejectedValueOnce(new Error('catalog failed'))
  await expect(read('models')).rejects.toThrow('catalog failed')
  expect(legacy.modelCatalog).not.toHaveBeenCalled()
  services.delete('modelController')
  await read('models')
  expect(legacy.modelCatalog).toHaveBeenCalledOnce()
})

it('keeps complete raw offsets through filtering, reversal and lookup on either host', async () => {
  const { read, sessionQuery, legacy, services } = fixture()
  const transcript = await read('ticket/t1/transcript', 't1') as { text: string }
  expect(transcript.text.split('\n').map(line => JSON.parse(line).read)).toEqual(['ticket/t1/message/3', 'ticket/t1/message/1'])
  const message = await read('ticket/t1/message/3', 't1') as { text: string }
  expect(JSON.parse(message.text).message.content).toEqual([{ type: 'text', text: 'reply' }])
  await expect(read('ticket/t1/message/2')).rejects.toThrow('Unknown transcript entry')
  expect(sessionQuery.readSession).toHaveBeenCalledWith('worker-t1')
  sessionQuery.readSession.mockRejectedValueOnce(new Error('invalid log'))
  await expect(read('ticket/t1/transcript')).rejects.toThrow('invalid log')
  expect(legacy.inspect).not.toHaveBeenCalled()
  services.clear()
  expect(await read('ticket/t1/transcript')).toEqual(transcript)
  expect(legacy.inspect).toHaveBeenCalledWith('worker-t1')
})

it('authorizes before querying the catalog or a different Worker log', async () => {
  const { read, modelController, sessionQuery } = fixture()
  await expect(read('models/p', 't1')).rejects.toThrow('main Session')
  await expect(read('ticket/t2/transcript', 't1')).rejects.toThrow('does not belong')
  expect(modelController.catalog).not.toHaveBeenCalled()
  expect(sessionQuery.readSession).not.toHaveBeenCalled()
})
