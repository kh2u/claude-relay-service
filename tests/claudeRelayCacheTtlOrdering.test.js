// 保留 ttl 之后：网关改写请求体不得产生「5m 在 1h 之前」的顺序（上游会回 400）
const mockAsync = () =>
  new Proxy({}, { get: (t, k) => (t[k] ||= jest.fn().mockResolvedValue(null)) })

jest.mock('../src/utils/logger', () => new Proxy({}, { get: (t, k) => (t[k] ||= jest.fn()) }))
jest.mock('../config/config', () => require('../config/config.example'), { virtual: true })
jest.mock('../src/models/redis', () => ({}))
jest.mock('../src/services/account/claudeAccountService', () => mockAsync())
jest.mock('../src/services/scheduler/unifiedClaudeScheduler', () => mockAsync())
jest.mock('../src/services/claudeCodeHeadersService', () => ({}))
jest.mock('../src/services/requestIdentityService', () => ({}))
jest.mock('../src/services/userMessageQueueService', () => ({
  isUserMessageRequest: () => false
}))
jest.mock('../src/utils/upstreamErrorHelper', () => mockAsync())

const relay = require('../src/services/relay/claudeRelayService')
const scheduler = require('../src/services/scheduler/unifiedClaudeScheduler')

const H = { type: 'ephemeral', ttl: '1h' }
const M = { type: 'ephemeral' }
const text = (t, cc) => ({ type: 'text', text: t, ...(cc && { cache_control: { ...cc } }) })
const user = (cc) => ({ role: 'user', content: [text('hi', cc)] })

// 上游按 tools → system → messages 的顺序处理断点
const ttls = (body) =>
  [
    ...(body.tools || []),
    ...[].concat(body.system || []),
    ...(body.messages || []).flatMap((m) => [].concat(m.content))
  ]
    .filter((b) => b?.cache_control)
    .map((b) => b.cache_control.ttl || '5m')
const ordered = (seq) => seq.join() === [...seq].sort().join() // '1h' < '5m'

const request = ({ tools, system, messages }) => ({
  model: 'claude-haiku-5-5',
  max_tokens: 16,
  ...(tools && { tools }),
  system,
  messages
})

describe.each([
  ['Claude Code client', true],
  ['non-Claude-Code client', false]
])('1h/5m ordering after rewriting, %s', (_name, isClaudeCode) => {
  const run = (req) => relay._processRequestBody(req, null, isClaudeCode)

  it.each([
    ['all 1h', H, H, H],
    ['1h prefix, 5m last message', H, H, M],
    ['1h tools, 5m after', H, M, M],
    ['all 5m', M, M, M]
  ])('%s', (_case, tool, system, message) => {
    const out = run(
      request({
        tools: [{ name: 't', input_schema: {}, cache_control: { ...tool } }],
        system: [text('sys', system)],
        messages: [user(message)]
      })
    )
    expect(ordered(ttls(out))).toBe(true)
  })

  it('trims more than 4 breakpoints without breaking the order or keeping more than 4', () => {
    const out = run(
      request({
        system: [text('a', H), text('b', H)],
        messages: [user(H), user(H), user(M), user(M)]
      })
    )
    const seq = ttls(out)
    expect(seq.length).toBeLessThanOrEqual(4)
    expect(ordered(seq)).toBe(true)
  })

  it('does not insert a breakpoint of its own for the configured system prompt', () => {
    const before = relay.systemPrompt
    relay.systemPrompt = 'configured prompt'
    try {
      const out = run(request({ system: [text('sys')], messages: [user(H)] }))
      expect(ttls(out)).toEqual(['1h'])
    } finally {
      relay.systemPrompt = before
    }
  })
})

describe('count_tokens goes through the same rewriting', () => {
  it.each([
    ['non-Claude-Code client', { 'user-agent': 'my-agent/1.0' }],
    ['Claude Code client', { 'user-agent': 'claude-cli/2.1.358 (external, cli)' }]
  ])('keeps ttl and order for a %s', async (_name, headers) => {
    scheduler.selectAccountForApiKey.mockResolvedValue({
      accountId: 'a',
      accountType: 'claude-official'
    })
    const sent = jest
      .spyOn(relay, '_makeClaudeRequest')
      .mockResolvedValue({ statusCode: 200, headers: {}, body: '{"input_tokens":1}' })
    jest.spyOn(relay, '_getProxyAgent').mockResolvedValue(null)

    await relay.relayRequest(
      request({ system: [text('sys', H)], messages: [user(M)] }),
      { id: 'k', name: 'k' },
      null,
      null,
      headers,
      { skipUsageRecord: true, customPath: '/v1/messages/count_tokens' }
    )

    expect(ttls(sent.mock.calls[0][0])).toEqual(['1h', '5m'])
    sent.mockRestore()
  })
})

describe('metadata on count_tokens', () => {
  const send = async (body, options) => {
    scheduler.selectAccountForApiKey.mockResolvedValue({
      accountId: 'a',
      accountType: 'claude-official'
    })
    const sent = jest
      .spyOn(relay, '_makeClaudeRequest')
      .mockResolvedValue({ statusCode: 200, headers: {}, body: '{"input_tokens":1}' })
    jest.spyOn(relay, '_getProxyAgent').mockResolvedValue(null)
    await relay.relayRequest(
      body,
      { id: 'k', name: 'k' },
      null,
      null,
      { 'user-agent': 'my-agent/1.0' },
      { skipUsageRecord: true, ...options }
    )
    const out = sent.mock.calls[0][0]
    sent.mockRestore()
    return out
  }
  const plain = () => ({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }] })
  const countTokens = { customPath: '/v1/messages/count_tokens' }

  it('is not injected', async () => {
    expect(await send(plain(), countTokens)).not.toHaveProperty('metadata')
  })

  it('sent by the client is removed', async () => {
    const out = await send({ ...plain(), metadata: { user_id: 'x' } }, countTokens)
    expect(out).not.toHaveProperty('metadata')
  })

  it('is still injected on normal messages requests', async () => {
    expect((await send(plain(), {})).metadata.user_id).toBeDefined()
  })
})
