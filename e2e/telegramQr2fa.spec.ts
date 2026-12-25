import { expect, test } from '@playwright/test'
import { isPasswordNeededError } from '../src/main/telegram/authErrors'
import { ipv6Bytes, proxyAuthority } from '../src/main/network/proxyTunnel'

// an earlier build: QR sign-in on a two-step-verification account showed a red
// "Account has 2FA enabled." and never reached the password step. GramJS
// catches SESSION_PASSWORD_NEEDED inside signInUserWithQrCode and, with no
// password callback supplied, rethrows that plain Error — no errorMessage —
// so the old regex on errorMessage alone never matched.
test('password-needed is recognised in both GramJS error shapes', () => {
  // Phone flow: Telegram RPC error.
  expect(isPasswordNeededError({ errorMessage: 'SESSION_PASSWORD_NEEDED' })).toBe(true)
  // QR flow: GramJS's plain rethrow.
  expect(isPasswordNeededError(new Error('Account has 2FA enabled.'))).toBe(true)
  // Anything else is not a password prompt.
  expect(isPasswordNeededError(new Error('PHONE_CODE_INVALID'))).toBe(false)
  expect(isPasswordNeededError({ errorMessage: 'AUTH_KEY_UNREGISTERED' })).toBe(false)
  expect(isPasswordNeededError(undefined)).toBe(false)
  expect(isPasswordNeededError(null)).toBe(false)
})

// an earlier build: HTTP CONNECT to a Telegram DC IPv6 address went out unbracketed
// and sing-box rejected it ("invalid port ... after host").
test('proxy authority brackets IPv6 literals only', () => {
  expect(proxyAuthority('2001:b28:f23d:f001::a', 443)).toBe('[2001:b28:f23d:f001::a]:443')
  expect(proxyAuthority('[2001:b28:f23d:f001::a]', 443)).toBe('[2001:b28:f23d:f001::a]:443')
  expect(proxyAuthority('149.154.167.50', 443)).toBe('149.154.167.50:443')
  expect(proxyAuthority('example.com', 8080)).toBe('example.com:8080')
})

test('ipv6 bytes parse for SOCKS5 ATYP 0x04', () => {
  expect(ipv6Bytes('2001:b28:f23d:f001::a')?.toString('hex')).toBe(
    '20010b28f23df001000000000000000a'
  )
  expect(ipv6Bytes('::1')?.toString('hex')).toBe('00000000000000000000000000000001')
  expect(ipv6Bytes('::ffff:149.154.167.50')?.toString('hex')).toBe(
    '00000000000000000000ffff959aa732'
  )
  expect(ipv6Bytes('149.154.167.50')).toBeUndefined()
  expect(ipv6Bytes('example.com')).toBeUndefined()
})
