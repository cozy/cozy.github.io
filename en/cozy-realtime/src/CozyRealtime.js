import MicroEE from 'microee'

import RetryManager from './RetryManager'
import SubscriptionList from './SubscriptionList'
import {
  raiseErrorAfterAttempts,
  timeBeforeSuccessful,
  baseWaitAfterFirstFailure,
  maxWaitBetweenRetries,
  maxBackgroundConnectionAttempts
} from './config'
import defaultLogger from './logger'
import {
  createWebSocket,
  getUrl,
  getToken,
  protocol,
  hasBrowserContext,
  getCozyClientFromOptions,
  isOnline
} from './utils'

/**
 * A cozy-client instance.
 * @typedef {import("cozy-client/dist/index").CozyClient} CozyClient
 */

/**
 * Manage the realtime interactions with a cozy stack
 */
class CozyRealtime {
  #run = null
  #readyWaiters = new Set()

  /**
   * @constructor
   * @param {object} options
   * @param {CozyClient}  options.client A cozy-client instance
   * @param {Function} [options.createWebSocket] The function used to create WebSocket instances
   * @param {object} [options.logger] A custom logger
   * @param {string} [options.sharedDriveId] - The ID of the shared drive to connect to
   * @param {boolean} [options.background] - Whether the shared drive connection is made by a background service rather than the user viewing the drive, so the stack does not mark the sharing as seen
   * @param {number} [options.maxReconnectionAttempts] - Give up reconnecting after this many failed attempts (defaults to unlimited, or a finite cap for background connections)
   */
  constructor(options) {
    this.sharedDriveId = options.sharedDriveId
    this.background = options.background
    this.maxReconnectionAttempts =
      options.maxReconnectionAttempts ??
      (this.background ? maxBackgroundConnectionAttempts : null)
    this.client = getCozyClientFromOptions(options)
    this.createWebSocket = options.createWebSocket || createWebSocket
    this.logger = options.logger || defaultLogger

    this.subscriptions = new SubscriptionList({ logger: options.logger })
    this.retryManager = new RetryManager({
      raiseErrorAfterAttempts,
      timeBeforeSuccessful,
      baseWaitAfterFirstFailure,
      maxWaitBetweenRetries,
      logger: options.logger
    })
    this.retryManager.on('error', err => this.emit('error', err))
    this.bindEventHandlers()
  }

  get isStarted() {
    return this.#run !== null
  }

  /**
   * Starts all handlers and try to connect if online.
   * If not online, the connection will take place when receiving
   * the `online` event.
   * @see onOnline()
   */
  start() {
    if (this.#run) return
    const run = this.#ensureRun()
    if (this.#isActive(run) && isOnline()) this.connect()
  }

  #ensureRun() {
    if (this.#run) return this.#run
    const run = { connecting: false, stopping: false }
    this.#run = run
    this.subscribeGlobalEvents()
    this.subscribeClientEvents()
    this.logger.info('started')
    this.emit('start')
    return run
  }

  #isActive(run) {
    return run !== null && this.#run === run && !run.stopping
  }

  /**
   * Creates and attach a WebSocket to the current instance
   *
   * @returns {WebSocket|null} the created websocket, or null if not attached
   */
  createSocket() {
    const run = this.#ensureRun()
    if (!this.#isActive(run)) return null
    if (this.hasWebSocket()) this.revokeWebSocket()

    this.logger.info('creating a new websocket…')
    const url = getUrl(this.client, this.sharedDriveId, this.background)
    if (!this.#isActive(run) || this.hasWebSocket()) return null

    try {
      const socket = this.createWebSocket(url, protocol)
      if (!this.#isActive(run) || this.hasWebSocket()) {
        this.#closeSocket(socket)
        return null
      }
      this.websocket = socket
      socket.authenticated = false
      socket.onmessage = this.onWebSocketMessage
      socket.onerror = this.onWebSocketError
      socket.onopen = this.onWebSocketOpen
      socket.onclose = this.onWebSocketClose
      return socket
    } catch (error) {
      if (this.#isActive(run)) this.onWebSocketError(error)
      return null
    }
  }

  /**
   * Connects a new websocket as soon as possible, starting realtime if needed
   */
  async connect({ immediate = false } = {}) {
    const run = this.#ensureRun()
    if (!this.#isActive(run)) return
    this.logger.info('connecting…')
    // avoid multiple concurrent calls to connect, keeps the first one
    if (run.connecting) {
      this.logger.debug('Pending reconnection, skipping reconnect')
      if (immediate) this.retryManager.stopCurrentAttemptWaitingTime()
    } else {
      this.logger.debug('No pending reconnection, will reconnect')
      try {
        run.connecting = true
        if (!immediate) await this.retryManager.waitBeforeNextAttempt()
        if (this.#isActive(run)) this.createSocket()
      } finally {
        run.connecting = false
      }
    }
  }

  /**
   * Throws the previous socket and connect a new one
   */
  async reconnect({ immediate = false } = {}) {
    const run = this.#ensureRun()
    if (!this.#isActive(run)) return
    if (
      this.maxReconnectionAttempts !== null &&
      this.retryManager.retries > this.maxReconnectionAttempts
    ) {
      this.logger.warn(
        `giving up reconnecting after ${this.retryManager.retries} failed attempts`
      )
      this.stop()
      return
    }
    if (this.hasWebSocket()) {
      this.revokeWebSocket()
    }
    if (this.#isActive(run)) this.connect({ immediate })
  }

  /**
   * Removes all handlers on a websocket to avoid callbacks from an old rejected socket
   */
  revokeWebSocket() {
    const socket = this.websocket
    this.websocket = null
    if (socket) {
      this.#closeSocket(socket)
    } else {
      this.logger.error(
        'Trying to revoke a websocket that is not attached. This should not happen'
      )
    }
    this.emit('disconnected')
  }

  #closeSocket(socket) {
    socket.onmessage = null
    socket.onerror = err => {
      this.logger.error(
        `Error while trying to close the websocket: ${err.message}`
      )
    }
    socket.onopen = null
    socket.onclose = null
    try {
      socket.close()
    } catch (_e) {
      // A transport that has already closed need not be closed again.
    }
  }

  /**
   * Closes the Realtime and cancels connection work for the current run
   */
  stop() {
    const run = this.#run
    if (!run || run.stopping) return
    run.stopping = true
    this.logger.info('stopped')
    this.unsubscribeGlobalEvents()
    this.unsubscribeClientEvents()
    this.retryManager.stopCurrentAttemptWaitingTime()
    this.retryManager.reset()
    this.#settleReadyWaiters(false)
    try {
      if (this.hasWebSocket()) {
        this.revokeWebSocket()
      }
    } finally {
      this.unsubscribeAll()
      this.#run = null
      this.emit('close')
    }
  }

  /**
   * Authenticates to the websocket
   * @private
   */
  authenticate() {
    if (this.isWebSocketOpen()) {
      const token = getToken(this.client)
      this.logger.debug('authenticate with', token)
      this.sendWebSocketMessage('AUTH', token)
      this.websocket.authenticated = true
    } else {
      this.logger.error(
        'Trying to authenticate to a non-opened websocket. This should not happen.',
        this.websocket,
        this.websocket && this.websocket.readyState
      )
    }
  }

  /**
   * Sends a message through the websocket
   *
   * @private
   * @param {string} method - like 'AUTH', 'SUBSCRIBE' or 'UNSUBSCRIBE'
   * @param {object} payload - message to be sent
   */
  sendWebSocketMessage(method, payload) {
    const message = JSON.stringify({ method, payload })
    this.websocket.send(message)
  }

  /**
   * Sends a realtime notification to the server
   *
   * @param {string} doctype
   * @param {string} id
   * @param {object} data
   */
  async sendNotification(doctype, id, data) {
    return this.client
      .getStackClient()
      .fetchJSON('POST', `/realtime/${doctype}/${id}`, {
        data
      })
  }
  send(...args) {
    if (!this.sendDeprecationNoticeSent) {
      this.sendDeprecationNoticeSent = true
      this.logger.warn(
        'Deprecation notice: CozyRealtime.send() is deprecated, please use CozyRealtime.sendNotification() from now on'
      )
    }
    return this.sendNotification(...args)
  }

  /**
   * Waits for the socket to be ready, or rejects if realtime stops first
   */
  async waitForSocketReady() {
    if (this.#run?.stopping) return Promise.reject()
    if (this.isWebSocketAuthenticated()) return true
    return new Promise((resolve, reject) => {
      this.#readyWaiters.add({ resolve, reject })
    })
  }

  #settleReadyWaiters(isReady) {
    for (const { resolve, reject } of this.#readyWaiters) {
      if (isReady) resolve()
      else reject()
    }
    this.#readyWaiters.clear()
  }

  /**
   * Is there a websocket?
   *
   * @private
   * @returns {boolean} true if there is a websocket (may be not open or not authenticated)
   */
  hasWebSocket() {
    return !!this.websocket
  }

  /**
   * Is the websocket opened?
   *
   * @private
   * @returns {boolean} true if opened, but may not be authenticated yet
   */
  isWebSocketOpen() {
    return !!(
      this.hasWebSocket() && this.websocket.readyState === WebSocket.OPEN
    )
  }

  /**
   * Is the websocket ready and authenticated?
   *
   * @private
   * @returns {boolean} true if opened and authenticated
   */
  isWebSocketAuthenticated() {
    return !!(this.isWebSocketOpen() && this.websocket.authenticated)
  }

  /* * * * * * * * * * */
  /* * SUBSCRIPTIONS * */
  /* * * * * * * * * * */

  /**
   * Subscribes to an event, type, id
   *
   * @see `normalizeSubscription()` which describe the special signature
   *
   * @param {EventName} event
   * @param {string} type
   * @param {string|undefined|function} id - (or handler is `handler` is undefined)
   * @param {function|undefined} handler - (not used if `id` is a function)
   */
  subscribe(event, type, id, handler) {
    const sub = this.normalizeSubscription(event, type, id, handler)
    const has = this.subscriptions.hasSameTypeAndId(sub)
    this.subscriptions.add(sub)
    this.start()
    // send to the server if there wasn't any subscription with that type & id before
    if (!this.sharedDriveId && !has && this.isWebSocketAuthenticated()) {
      this.sendSubscription(sub.type, sub.id)
    }
  }

  /**
   * Unsubscribes to an event, type, id
   *
   * @see `normalizeSubscription()` which describe the special signature
   *
   * @param {EventName} event
   * @param {string} type
   * @param {string|undefined|function} id - (or handler is `handler` is undefined)
   * @param {function|undefined} handler - (not used if `id` is a function)
   */
  unsubscribe(event, type, id, handler) {
    const sub = this.normalizeSubscription(event, type, id, handler)
    this.subscriptions.remove(sub)
    // if there is no more subscription of this type & id
    // then unsubscribe to the server
    const has = this.subscriptions.hasSameTypeAndId(sub)
    if (!this.sharedDriveId && !has && this.isWebSocketAuthenticated()) {
      this.sendUnsubscription(sub.type, sub.id)
    }
    // if this was the last subscription, stop the realtime
    if (this.subscriptions.isEmpty()) this.stop()
  }

  /**
   * Unsubscribes to all events
   */
  unsubscribeAll() {
    const all = this.subscriptions.getAll()
    for (const { event, type, id, handler } of all) {
      this.unsubscribe(event, type, id, handler)
    }
  }

  /**
   * Sends all subscriptions to the current socket
   * @private
   */
  sendSubscriptions() {
    const pairs = this.subscriptions.getAllTypeAndIdPairs()
    for (const { type, id } of pairs) {
      this.sendSubscription(type, id)
    }
  }

  /**
   * Sends subscription to the websocket
   *
   * @private
   * @param {string} type - a doctype to subscribe to
   * @param {string} id - optional, a id to subscribe to
   */
  sendSubscription(type, id) {
    if (this.isWebSocketOpen()) {
      const payload = id ? { type, id } : { type }
      this.logger.debug('send subscription to', payload.type, payload.id)
      this.sendWebSocketMessage('SUBSCRIBE', payload)
    } else {
      this.logger.error(
        'Trying to subscribe on a non-ready socket. This should not happen. Type and id:',
        type,
        id
      )
    }
  }

  /**
   * Sends unsubscription to the websocket
   *
   * @private
   * @param {string} type - a doctype to unsubscribe to
   * @param {string} id - optional, a id to unsubscribe to
   */
  sendUnsubscription(type, id) {
    if (this.isWebSocketOpen()) {
      const payload = id ? { type, id } : { type }
      this.logger.debug('send unsubscription to', payload.type, payload.id)
      this.sendWebSocketMessage('UNSUBSCRIBE', payload)
    } else {
      this.logger.error(
        'Trying to subscribe on a non-ready socket. This should not happen. Type and id:',
        type,
        id
      )
    }
  }

  /**
   * Normalizes a subscription request object
   *
   * This allows to support the two different signatures possible
   * for the subscribe() and the unsubscribe() methods.
   *
   * One can call subscribe(event, type, id, handler) or
   * (event, type, handler) without an id. This method does normalize
   * so we can receive { event, type, id, handler } correctly whatever
   * the developper uses.
   *
   * @private
   * @param {EventName} event
   * @param {string} type
   * @param {string|undefined|function} id - (or handler is `handler` is undefined)
   * @param {function|undefined} handler - (not used if `id` is a function)
   * @returns {Subscription}
   */
  normalizeSubscription(event, type, id, handler) {
    return {
      event: event ? event.toUpperCase() : event,
      type: type,
      id: handler ? id : null,
      handler: handler || id
    }
  }

  /* * * * * * * */
  /* * EVENTS  * */
  /* * * * * * * */

  /**
   * Binds event handlers to the current instance
   * @private
   */
  async bindEventHandlers() {
    // cozy client
    this.onClientLogin = this.onClientLogin.bind(this)
    this.onClientTokenRefreshed = this.onClientTokenRefreshed.bind(this)
    this.onClientLogout = this.onClientLogout.bind(this)
    // global events
    this.onOnline = this.onOnline.bind(this)
    this.onOffline = this.onOffline.bind(this)
    this.onVisibilityChange = this.onVisibilityChange.bind(this)
    // websocket
    this.onWebSocketMessage = this.onWebSocketMessage.bind(this)
    this.onWebSocketError = this.onWebSocketError.bind(this)
    this.onWebSocketOpen = this.onWebSocketOpen.bind(this)
    this.onWebSocketClose = this.onWebSocketClose.bind(this)
  }

  /* * * * * * * * * * * * */
  /* * WebSocket EVENTS  * */
  /* * * * * * * * * * * * */

  /**
   * When receiving a message from the Realtime socket - Invokes subscribed handlers
   *
   * @private
   * @param {object} message
   */
  onWebSocketMessage(message) {
    const run = this.#run
    const socket = this.websocket
    const { event, payload } = JSON.parse(message.data)
    this.logger.info('receive message from server', { event, payload })
    const handlers = this.subscriptions.getAllHandlersForEvent(
      event,
      payload.type,
      payload.id
    )
    for (const handler of handlers) {
      if (!this.#isActive(run) || this.websocket !== socket) return
      try {
        handler({ ...payload.doc, _type: payload.type })
      } catch (_e) {
        this.logger.error(
          `handler did throw for ${event}, ${payload.type}, ${payload.id}`
        )
      }
    }
    if (event === 'error') {
      this.logger.warn('Stack returned an error', payload)
    }
  }

  /**
   * When an error raises in a websocket - reconnects
   * @private
   */
  onWebSocketError(error) {
    this.logger.info('An error was raised on the websocket', error)
    this.#onWebSocketFailure(error)
  }

  /**
   * When a websocket manages to get opened - authenticates and subscribes
   * @private
   */
  onWebSocketOpen() {
    this.retryManager.onSuccess()
    this.authenticate()
    this.sendSubscriptions()
    this.#settleReadyWaiters(true)
    this.emit('ready')
  }

  /**
   * When a websocket is closed by something else - reconnects
   * @private
   */
  onWebSocketClose(event) {
    this.logger.info('The current websocket was closed by a third party', event)
    this.#onWebSocketFailure(event)
  }

  #onWebSocketFailure(error) {
    const run = this.#run
    if (!this.#isActive(run)) return
    this.retryManager.onFailure(error)
    if (this.#isActive(run)) this.reconnect()
  }

  /* * * * * * * * * * * * * */
  /* * Cozy Client EVENTS  * */
  /* * * * * * * * * * * * * */

  /**
   * Registers event handlers for cozy-client events
   * @private
   */
  subscribeClientEvents() {
    this.client.on('login', this.onClientLogin)
    this.client.on('tokenRefreshed', this.onClientTokenRefreshed)
    this.client.on('logout', this.onClientLogout)
  }

  /**
   * Unregisters event handlers for cozy-client events
   * @private
   */
  unsubscribeClientEvents() {
    this.client.removeListener('login', this.onClientLogin)
    this.client.removeListener('tokenRefreshed', this.onClientTokenRefreshed)
    this.client.removeListener('logout', this.onClientLogout)
  }

  /**
   * When the cozy-client instance successfully login - re-authenticates
   * @private
   */
  onClientLogin() {
    this.logger.info('Received login from cozy-client')
    if (this.isWebSocketOpen()) {
      this.authenticate()
      // send subscriptions again, permissions may have changed
      this.sendSubscriptions()
    }
  }

  /**
   * When the cozy-client instance refresh its access token - re-authenticates
   * @private
   */
  onClientTokenRefreshed() {
    // The stack doesn't need a reconnection or a reauthentication
    // if we already have authenticated correctly.
    // We however can't assert that the token sent was not expired.
    // If this happenned, we should throw the socket and reconnect.
    //  Let's do that in all cases, as it won't be frequent anyways.
    if (this.#isActive(this.#run) && this.hasWebSocket()) {
      this.reconnect()
    }
  }

  /**
   * When the cozy-client instance logs out - throws the socket, don't reconnect yet (no authentication)
   * @private
   */
  onClientLogout() {
    if (this.hasWebSocket()) {
      this.revokeWebSocket()
    }
  }

  /* * * * * * * * * * * * * * * */
  /* * Global (browser) EVENTS * */
  /* * * * * * * * * * * * * * * */

  /**
   * Subscribes to global events
   * @private
   */
  subscribeGlobalEvents() {
    if (hasBrowserContext && window.addEventListener) {
      window.addEventListener('online', this.onOnline)
      window.addEventListener('offline', this.onOffline)
      window.addEventListener('visibilitychange', this.onVisibilityChange)
    }
  }

  /**
   * Unsubscribes to global events
   * @private
   */
  unsubscribeGlobalEvents() {
    if (hasBrowserContext && window.removeEventListener) {
      window.removeEventListener('online', this.onOnline)
      window.removeEventListener('offline', this.onOffline)
      window.removeEventListener('visibilitychange', this.onVisibilityChange)
    }
  }

  /**
   * When going online again - throws the socket and reconnect
   * @private
   */
  onOnline() {
    if (!this.#isActive(this.#run)) return
    this.logger.info('reconnect because receiving an online event')
    this.reconnect({ immediate: true })
  }

  /**
   * When going offline - throws the socket, don't try to reconnect yet
   * @private
   */
  onOffline() {
    this.hasWebSocket() && this.revokeWebSocket()
  }

  /**
   * When the page visibility changes
   * @private
   */
  onVisibilityChange() {
    if (document.visibilityState && document.visibilityState === 'visible') {
      // if we have a reconnect waiting, do it immediatly
      this.retryManager.stopCurrentAttemptWaitingTime()
    }
  }
}

MicroEE.mixin(CozyRealtime)

export default CozyRealtime
