/**
 * @jest-environment-options {"userAgent": "ua-test"}
 */
describe('the jsdom environment', () => {
  it('takes the userAgent option', () => {
    expect(navigator.userAgent).toBe('ua-test')
  })
})
