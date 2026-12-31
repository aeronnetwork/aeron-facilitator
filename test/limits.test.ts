import { describe, expect, it, vi } from 'vitest'
import { callerKey, limiter } from '../src/limits.js'

const req = (headers: Record<string, string>) => new Request('https://x402.aeron.network/verify', { headers })

describe('callerKey', () => {
  it('is the address the request came from', () => {
    expect(callerKey(req({ 'cf-connecting-ip': '203.0.113.7' }))).toBe('203.0.113.7')
  })

  it('counts an IPv6 /64 as one caller, however it is written', () => {
    const key = callerKey(req({ 'cf-connecting-ip': '2001:db8:0:1::5' }))
    expect(callerKey(req({ 'cf-connecting-ip': '2001:db8::1:aaaa:bbbb:cccc:dddd' }))).toBe(key)
    expect(callerKey(req({ 'cf-connecting-ip': '2001:db8:0:2::5' }))).not.toBe(key)
  })

  it('tells sellers on Workers apart, since they all share one address', () => {
    const shared = '2a06:98c0:3600::103'
    const a = callerKey(req({ 'cf-connecting-ip': shared, 'cf-worker': 'a.example' }))
    expect(a).not.toBe(callerKey(req({ 'cf-connecting-ip': shared, 'cf-worker': 'b.example' })))
  })

  it('ignores a cf-worker header from anywhere else, which anyone can send', () => {
    expect(callerKey(req({ 'cf-connecting-ip': '203.0.113.7', 'cf-worker': 'x' }))).toBe('203.0.113.7')
  })
})

describe('limiter', () => {
  it('passes the answer of the binding on', async () => {
    const limit = vi.fn(async () => ({ success: false }))
    expect(await limiter({ limit })('k')).toBe(false)
    expect(limit).toHaveBeenCalledWith({ key: 'k' })
  })

  it('a broken limiter does not stop payments', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await limiter({ limit: async () => { throw new Error('down') } })('k')).toBe(true)
    expect(quiet).toHaveBeenCalled()
    quiet.mockRestore()
  })
})
