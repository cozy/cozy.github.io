const BaseJSDOMEnvironment = require('@jest/environment-jsdom-abstract').default
const jsdom = require('jsdom')

// The base class builds a jsdom ResourceLoader for the userAgent option, which
// jsdom 31 no longer has: pass it the way jsdom 31 takes it, in `resources`
function withUserAgentResources(config) {
  const { userAgent, ...options } = config.projectConfig.testEnvironmentOptions
  if (typeof userAgent !== 'string') return config
  return {
    ...config,
    projectConfig: {
      ...config.projectConfig,
      testEnvironmentOptions: { ...options, resources: { userAgent } }
    }
  }
}

class JsdomEnvironment extends BaseJSDOMEnvironment {
  constructor(config, context) {
    super(withUserAgentResources(config), context, jsdom)
  }
}

module.exports = JsdomEnvironment
