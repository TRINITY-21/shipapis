import { describe, expect, it } from 'vitest'
import { joinSampleUrl } from '../../src/lib/sample-url'

describe('joinSampleUrl — the sample endpoint a submitter types, joined onto the base URL', () => {
  it('joins a path onto the base', () => {
    expect(joinSampleUrl('https://api.example.com', '/forecast?x=1')).toEqual({
      path: '/forecast?x=1',
      url: 'https://api.example.com/forecast?x=1',
    })
  })

  it('adds the leading slash a submitter left out, and drops trailing slashes of the base', () => {
    expect(joinSampleUrl('https://api.example.com//', 'v1/things')).toEqual({
      path: '/v1/things',
      url: 'https://api.example.com/v1/things',
    })
  })

  it('cuts a full URL under the base back to its path', () => {
    expect(joinSampleUrl('https://api.example.com/v1', ' https://api.example.com/v1/things?a=b ')).toEqual({
      path: '/things?a=b',
      url: 'https://api.example.com/v1/things?a=b',
    })
  })

  it('treats the base itself as the root path', () => {
    expect(joinSampleUrl('https://api.example.com', 'https://api.example.com')).toEqual({
      path: '/',
      url: 'https://api.example.com/',
    })
  })

  it('keeps a full URL on another host as it is, instead of gluing it onto the base', () => {
    expect(joinSampleUrl('https://api.example.com', 'HTTPS://other.example.org/data')).toEqual({
      path: 'HTTPS://other.example.org/data',
      url: 'HTTPS://other.example.org/data',
    })
  })

  it('does not mistake a host that merely starts with the base for the base', () => {
    expect(joinSampleUrl('https://api.example.com', 'https://api.example.com.evil.test/x')).toEqual({
      path: 'https://api.example.com.evil.test/x',
      url: 'https://api.example.com.evil.test/x',
    })
  })
})
