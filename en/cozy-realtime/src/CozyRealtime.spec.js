/* eslint-disable no-console */
import { waitFor } from '@testing-library/dom'
import MicroEE from 'microee'
import { Server } from 'mock-socket'

import CozyRealtime from './CozyRealtime'
import {
  allowDoubleSubscriptions,
  baseWaitAfterFirstFailure,
  maxBackgroundConnectionAttempts,
  requireDoubleUnsubscriptions
} from './config'
import logger from './logger'
import { protocol } from './utils'

const testLogger = logger.minilog('test/cozy-realtime')

logger.minilog.suggest
  .clear()
  .allow('cozy-realtime', 'debug')
  .allow('test/cozy-realtime', 'debug')

logger.minilog.disable()

const type = 'io.cozy.files'
const id = 'my-document-id'
const message = { message: 'hello' }
const doc = { ...message, _type: type }
const event = 'UPDATED'
const payload = { type, doc, id }

const defaultClientUri = 'https://cozy.tools/'
const defaultClientToken = 'MY-TOKEN'
const defaultWebsocketURI =
  defaultClientUri.replace(/^http/, 'ws') + 'realtime/'

class TaskQueue {
  constructor() {
    this.tasks = []
  }
  registerLast(task) {
    this.tasks.push(task)
  }
  registerFirst(task) {
    this.tasks.unshift(task)
  }

  async flush() {
    for (let task of this.tasks) {
      try {
        await task()
      } catch (e) {
        console.error(e)
        console.warn('Could not execute task, see error above')
      }
    }
    this.tasks = []
  }
}

const cleaner = new TaskQueue()

function createCozyClient({ uri, token } = {}) {
  const stackClient = {
    getAccessToken: () => token || defaultClientToken,
    uri: uri || defaultClientUri,
    fetchJSON: jest.fn()
  }
  class CozyClientMock {
    getStackClient() {
      return stackClient
    }
  }
  MicroEE.mixin(CozyClientMock)
  return new CozyClientMock()
}

function createRealtime(options = {}) {
  const { client, uri, token, ...opts } = options
  const realtime = new CozyRealtime({
    client: client || createCozyClient({ uri, token }),
    ...opts
  })
  cleaner.registerFirst(() => realtime.stop())
  return realtime
}

function createSocketServer({
  wsuri: wsURIOption,
  verifyClient: verifyClientOption,
  onconnect,
  onmessage,
  onauth,
  onsubscribe,
  onunsubscribe,
  onunknownmessage,
  oneverymessage
} = {}) {
  const wsuri = wsURIOption || defaultWebsocketURI
  let verifyClient = verifyClientOption
  if (verifyClientOption === false) {
    verifyClient = () => false
  }
  const options = verifyClient ? { verifyClient } : {}
  const server = new Server(wsuri, options)
  server.emitMessage = (event, payload) => {
    testLogger.info('send message to client', { event, payload })
    server.emit('message', JSON.stringify({ event, payload }))
  }
  server.onauth = onauth || jest.fn()
  server.onsubscribe = onsubscribe || jest.fn()
  server.onunsubscribe = onunsubscribe || jest.fn()
  server.onunknownmessage = onunknownmessage || jest.fn()
  server.oneverymessage =
    oneverymessage ||
    jest.fn().mockImplementation(data => {
      testLogger.debug('receive message from client', data)
    })
  server.onmessage =
    onmessage ||
    jest.fn().mockImplementation(json => {
      const data = JSON.parse(json)
      server.oneverymessage(data)
      if (data.method == 'AUTH') server.onauth(data.payload)
      else if (data.method == 'SUBSCRIBE') server.onsubscribe(data.payload)
      else if (data.method == 'UNSUBSCRIBE') server.onunsubscribe(data.payload)
      else server.onunknownmessage(data)
    })
  server.onconnect =
    onconnect ||
    jest.fn().mockImplementation(socket => {
      server.lastOpenedSocket = socket
      testLogger.debug('receive new socket connection from client')
      socket.on('message', server.onmessage)
    })
  server.on('connection', server.onconnect)
  // the mock-socket server doesn't seem to dispath the 'close' event
  // on server side despite what the doc is saying, so we cheat…
  server.hasClosedLastSocket = () => {
    return server.lastOpenedSocket.readyState === 3
  }
  cleaner.registerLast(() => {
    return new Promise(resolve => {
      server.stop(resolve)
    })
  })
  return server
}

/** * TEST ***/

describe('CozyRealtime', () => {
  afterEach(async () => {
    await cleaner.flush()
  })

  describe('sendNotification', () => {
    it('posts a message to the stack', async () => {
      const client = createCozyClient()
      const fetchJSON = client.getStackClient().fetchJSON
      const realtime = createRealtime({ client })
      await realtime.sendNotification(type, id, message)
      const route = `/realtime/${type}/${id}`
      expect(fetchJSON).toHaveBeenCalledWith('POST', route, { data: message })
    })
  })

  describe('subscribe', () => {
    it('creates a WebSocket using the given createWebSocket function', async () => {
      const createWebSocket = jest.fn()

      createSocketServer()
      const realtime = createRealtime({ createWebSocket })

      const handler = jest.fn()
      realtime.subscribe(event, type, handler)

      await waitFor(() => expect(createWebSocket).toHaveBeenCalled())

      expect(createWebSocket).toHaveBeenCalledWith(
        defaultWebsocketURI,
        protocol
      )
    })

    it('receives a subscription on the server', done => {
      const server = createSocketServer()
      const realtime = createRealtime()
      server.onsubscribe.mockImplementation(data => {
        expect(data).toHaveProperty('type', type)
        done()
      })
      realtime.subscribe(event, type, jest.fn())
    })

    describe('when subscribing before the socket being ready', () => {
      it('should receive corresponding messages on the handler', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn().mockImplementation(data => {
          expect(data).toEqual(doc)
        })
        realtime.subscribe(event, type, handler)

        await realtime.waitForSocketReady()
        server.emitMessage(event, payload)
        await waitFor(() => expect(handler).toHaveBeenCalled())
      })
    })

    describe('when subscribing before the socket being ready', () => {
      it('should receive corresponding messages on the handler', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn().mockImplementation(data => {
          expect(data).toEqual(doc)
        })

        realtime.subscribe('DELETED', 'io.cozy.notes', 'other-id', handler)
        await realtime.waitForSocketReady()

        realtime.subscribe(event, type, handler)
        await waitFor(() => expect(server.onsubscribe).toHaveBeenCalledTimes(2))
        server.emitMessage(event, payload)
        await waitFor(() => expect(handler).toHaveBeenCalled())
      })
    })

    it('should not trigger on message for other types', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()

      const handler = jest.fn()
      const sentinel = jest.fn()
      realtime.subscribe(event, 'other-type', id, handler)
      realtime.subscribe(event, type, sentinel)

      await realtime.waitForSocketReady()
      server.emitMessage(event, payload)
      await waitFor(() => expect(sentinel).toHaveBeenCalled())

      expect(handler).not.toHaveBeenCalled()
    })

    it('should not trigger on message for other events', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()

      const handler = jest.fn()
      const sentinel = jest.fn()
      realtime.subscribe('DELETED', type, id, handler)
      realtime.subscribe('UPDATED', type, sentinel)

      await realtime.waitForSocketReady()
      server.emitMessage('UPDATED', payload)
      await waitFor(() => expect(sentinel).toHaveBeenCalled())

      expect(handler).not.toHaveBeenCalled()
    })

    describe('without an id', () => {
      it('should be able to trigger on a payload with an id', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn().mockImplementation(data => {
          expect(data).toEqual(doc)
        })
        realtime.subscribe(event, type, handler)

        await realtime.waitForSocketReady()
        server.emitMessage(event, payload)
        await waitFor(() => expect(handler).toHaveBeenCalled())
      })

      it('should be able to trigger on a payload without an id', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn().mockImplementation(data => {
          expect(data).toEqual(doc)
        })
        realtime.subscribe('CREATED', type, handler)

        await realtime.waitForSocketReady()
        server.emitMessage('CREATED', { type, doc })
        await waitFor(() => expect(handler).toHaveBeenCalled())
      })
    })

    describe('with an id', () => {
      it('should trigger for corresponding events', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn().mockImplementation(data => {
          expect(data).toEqual(doc)
        })
        realtime.subscribe(event, type, id, handler)

        await realtime.waitForSocketReady()
        server.emitMessage(event, payload)
        await waitFor(() => expect(handler).toHaveBeenCalled())
      })

      it('should not trigger for other ids', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn()
        const sentinel = jest.fn()
        realtime.subscribe(event, type, 'other_id', handler)
        realtime.subscribe(event, type, id, sentinel)

        await realtime.waitForSocketReady()
        server.emitMessage(event, payload)
        await waitFor(() => expect(sentinel).toHaveBeenCalled())

        expect(handler).not.toHaveBeenCalled()
      })
    })

    it('should accept an subscription with an undefined id', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()

      const handler = jest.fn().mockImplementation(data => {
        expect(data).toEqual(doc)
      })
      realtime.subscribe(event, type, undefined, handler)

      await realtime.waitForSocketReady()
      server.emitMessage(event, payload)
      await waitFor(() => expect(handler).toHaveBeenCalled())
    })

    it('should allow multiple handlers for the same message', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()

      const handler1 = jest.fn().mockImplementation(data => {
        expect(data).toEqual(doc)
      })
      const handler2 = jest.fn().mockImplementation(data => {
        expect(data).toEqual(doc)
      })

      realtime.subscribe(event, type, undefined, handler1)
      realtime.subscribe(event, type, undefined, handler2)

      await realtime.waitForSocketReady()
      server.emitMessage(event, payload)
      await waitFor(() => {
        expect(handler1).toHaveBeenCalled()
        expect(handler2).toHaveBeenCalled()
      })
    })

    if (allowDoubleSubscriptions) {
      it('should call twice the handler if subscribe 2 times', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn().mockImplementation(data => {
          expect(data).toEqual(doc)
        })

        realtime.subscribe(event, type, undefined, handler)
        realtime.subscribe(event, type, undefined, handler)

        await realtime.waitForSocketReady()
        server.emitMessage(event, payload)
        await waitFor(() => expect(handler).toHaveBeenCalledTimes(2))
      })
    } else {
      it('should not call the handler twice in case of double subscription', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn()
        const sentinel = jest.fn()
        realtime.subscribe(event, type, undefined, handler)
        realtime.subscribe(event, type, undefined, handler)
        realtime.subscribe(event, type, undefined, sentinel)

        await realtime.waitForSocketReady()
        server.emitMessage(event, payload)
        await waitFor(() => expect(sentinel).toHaveBeenCalled())

        expect(handler).toHaveBeenCalledTimes(1)
      })
    }
  })

  describe('unsubscribe', () => {
    describe('when unsubscribing before the socket being ready', () => {
      it('should not trigger the handler after unsubscription', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn()
        const sentinel = jest.fn()
        realtime.subscribe(event, type, undefined, sentinel)
        realtime.subscribe(event, type, undefined, handler)
        realtime.unsubscribe(event, type, undefined, handler)

        await realtime.waitForSocketReady()
        server.emitMessage(event, payload)
        await waitFor(() => expect(sentinel).toHaveBeenCalled())

        expect(handler).not.toHaveBeenCalled()
      })
    })

    describe('when unsubscribing after the socket being ready', () => {
      it('should not trigger the handler after unsubscription', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn()
        const sentinel = jest.fn()
        realtime.subscribe(event, type, undefined, handler)
        realtime.subscribe(event, type, undefined, sentinel)

        await realtime.waitForSocketReady()
        realtime.unsubscribe(event, type, undefined, handler)
        server.emitMessage(event, payload)
        await waitFor(() => expect(sentinel).toHaveBeenCalled())

        expect(handler).not.toHaveBeenCalled()
      })
    })

    it('should allow unattended unsubscription', async () => {
      createSocketServer()
      const realtime = createRealtime()

      const handler = jest.fn()
      realtime.subscribe(event, type, undefined, handler)
      realtime.unsubscribe(event, 'io.cozy.notes', undefined, handler)

      await realtime.waitForSocketReady()
    })

    if (allowDoubleSubscriptions) {
      if (requireDoubleUnsubscriptions) {
        it('should require a double unsubscription for a double subscription', async () => {
          const server = createSocketServer()
          const realtime = createRealtime()

          const handler = jest.fn()
          realtime.subscribe(event, type, undefined, handler)
          realtime.subscribe(event, type, undefined, handler)
          realtime.unsubscribe(event, type, undefined, handler)
          await realtime.waitForSocketReady()

          // first unsubscription leaves one handler
          server.emitMessage(event, payload)
          await waitFor(() => expect(handler).toHaveBeenCalledTimes(1))

          // second unsubscription should not trigger the handler anymore
          realtime.unsubscribe(event, type, undefined, handler)
          await waitFor(() => expect(server.hasClosedLastSocket()).toBeTruthy())
          server.emitMessage(event, payload)

          expect(handler).toHaveBeenCalledTimes(1)
        })
      } else {
        it('should not require a double unsubscription for a double subscription', async () => {
          const server = createSocketServer()
          const realtime = createRealtime()

          const handler = jest.fn()
          const sentinel = jest.fn()
          realtime.subscribe(event, type, undefined, handler)
          realtime.subscribe(event, type, undefined, handler)
          realtime.subscribe(event, type, undefined, sentinel)
          realtime.unsubscribe(event, type, undefined, handler)
          await realtime.waitForSocketReady()

          server.emitMessage(event, payload)
          await waitFor(() => expect(sentinel).toHaveBeenCalled())
          expect(handler).not.toHaveBeenCalled()
        })
      }
    }

    describe('when unsubscribing the last subscription', () => {
      it('should close the websocket', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn()
        realtime.subscribe(event, type, undefined, handler)

        await realtime.waitForSocketReady()
        realtime.unsubscribe(event, type, undefined, handler)

        await waitFor(() => expect(server.hasClosedLastSocket()).toBeTruthy())
      })
    })
  })

  describe('unsubscribeAll', () => {
    it('should remove all subscriptions', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()

      const handler = jest.fn()
      realtime.subscribe(event, type, undefined, handler)

      await realtime.waitForSocketReady()
      realtime.unsubscribeAll()
      await waitFor(() => expect(server.hasClosedLastSocket()).toBeTruthy())
      server.emitMessage(event, payload)

      expect(handler).not.toHaveBeenCalled()
    })

    it('should close the socket', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()

      const handler = jest.fn()
      realtime.subscribe(event, type, undefined, handler)

      await realtime.waitForSocketReady()
      realtime.unsubscribeAll()

      await waitFor(() => expect(server.hasClosedLastSocket()).toBeTruthy())
    })
  })

  describe('stop', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    const enterBackoff = async server => {
      await jest.advanceTimersByTimeAsync(20)
      expect(server.clients()).toHaveLength(1)
      server.lastOpenedSocket.close()
      await jest.advanceTimersByTimeAsync(20)
      expect(server.onconnect).toHaveBeenCalledTimes(2)
      server.lastOpenedSocket.close()
      await jest.advanceTimersByTimeAsync(20)
      expect(server.clients()).toHaveLength(0)
      expect(jest.getTimerCount()).toBe(1)
    }

    it('reports whether realtime has started before the socket is ready', () => {
      const realtime = createRealtime()
      expect(realtime.isStarted).toBe(false)

      realtime.start()
      expect(realtime.isStarted).toBe(true)
      expect(realtime.hasWebSocket()).toBe(false)

      realtime.stop()
      expect(realtime.isStarted).toBe(false)

      realtime.start()
      expect(realtime.isStarted).toBe(true)
      realtime.stop()
    })

    it('does not open a socket after the last subscription is removed during startup', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()
      const handler = jest.fn()
      const ready = jest.fn()
      realtime.on('ready', ready)

      realtime.subscribe(event, type, handler)
      const stopped = expect(
        realtime.waitForSocketReady()
      ).rejects.toBeUndefined()
      realtime.unsubscribe(event, type, handler)
      await stopped
      await jest.advanceTimersByTimeAsync(20)

      expect(server.clients()).toHaveLength(0)
      expect(server.onconnect).not.toHaveBeenCalled()
      expect(ready).not.toHaveBeenCalled()
      expect(realtime.listeners('ready')).toEqual([ready])
    })

    it('clears the backoff without attempting another connection', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()
      realtime.subscribe(event, type, jest.fn())
      await enterBackoff(server)

      realtime.stop()
      const pendingTimers = jest.getTimerCount()
      await jest.advanceTimersByTimeAsync(baseWaitAfterFirstFailure + 20)

      expect(server.clients()).toHaveLength(0)
      expect(server.onconnect).toHaveBeenCalledTimes(2)
      expect(pendingTimers).toBe(0)
    })

    it.each([
      [defaultWebsocketURI, {}],
      [
        'wss://cozy.tools/sharings/drives/drive1/realtime',
        { sharedDriveId: 'drive1' }
      ]
    ])(
      'restarts %s before the old backoff expires with only the new subscriptions',
      async (wsuri, options) => {
        const server = createSocketServer({ wsuri })
        const realtime = createRealtime(options)
        const oldHandler = jest.fn()
        const newHandler = jest.fn()
        realtime.subscribe(event, type, oldHandler)
        await enterBackoff(server)

        realtime.stop()
        realtime.subscribe(event, type, newHandler)
        await jest.advanceTimersByTimeAsync(20)

        expect(server.clients()).toHaveLength(1)
        expect(realtime.isWebSocketAuthenticated()).toBe(true)
        const socket = server.lastOpenedSocket
        server.emitMessage(event, payload)
        await jest.advanceTimersByTimeAsync(baseWaitAfterFirstFailure + 20)

        expect(server.clients()).toEqual([socket])
        expect(server.onconnect).toHaveBeenCalledTimes(3)
        expect(newHandler).toHaveBeenCalledWith(doc)
        expect(oldHandler).not.toHaveBeenCalled()
      }
    )

    it.each(['connect', 'reconnect', 'createSocket'])(
      'can stop a socket opened directly by %s',
      async method => {
        const server = createSocketServer()
        const realtime = createRealtime()
        await realtime[method]()
        await jest.advanceTimersByTimeAsync(20)
        expect(server.clients()).toHaveLength(1)
        expect(realtime.isWebSocketAuthenticated()).toBe(true)

        realtime.stop()
        await jest.advanceTimersByTimeAsync(20)

        expect(server.clients()).toHaveLength(0)
        expect(server.onconnect).toHaveBeenCalledTimes(1)
      }
    )

    it('does not open a replacement if a disconnected listener stops realtime', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()
      realtime.start()
      await jest.advanceTimersByTimeAsync(20)
      expect(server.clients()).toHaveLength(1)
      realtime.once('disconnected', () => realtime.stop())

      await realtime.connect()
      await jest.advanceTimersByTimeAsync(20)

      expect(server.clients()).toHaveLength(0)
      expect(server.onconnect).toHaveBeenCalledTimes(1)
    })

    it('closes the socket if the transport factory stops realtime', async () => {
      const server = createSocketServer()
      let socket
      const realtime = createRealtime({
        createWebSocket(url, protocols) {
          socket = new WebSocket(url, protocols)
          realtime.stop()
          return socket
        }
      })
      realtime.start()
      await jest.advanceTimersByTimeAsync(20)

      expect(socket.readyState).toBe(WebSocket.CLOSED)
      expect(server.clients()).toHaveLength(0)
      expect(server.onauth).not.toHaveBeenCalled()
      expect(realtime.hasWebSocket()).toBe(false)
    })

    it('does not resolve a new ready wait from an old ready event', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()
      let isNextReady = false
      realtime.start()
      const firstReady = expect(
        realtime.waitForSocketReady()
      ).resolves.toBeUndefined()
      realtime.once('ready', async () => {
        realtime.stop()
        realtime.start()
        await realtime.waitForSocketReady()
        isNextReady = true
      })

      await jest.advanceTimersByTimeAsync(4)
      await firstReady
      expect(server.onconnect).toHaveBeenCalledTimes(1)
      expect(isNextReady).toBe(false)

      await jest.advanceTimersByTimeAsync(20)
      expect(server.onconnect).toHaveBeenCalledTimes(2)
      expect(isNextReady).toBe(true)
    })

    it('closes the live socket and clears its pending success timer', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()
      const closed = jest.fn()
      realtime.on('close', closed)
      realtime.subscribe(event, type, jest.fn())
      await jest.advanceTimersByTimeAsync(20)
      expect(server.clients()).toHaveLength(1)
      expect(jest.getTimerCount()).toBe(1)

      realtime.stop()
      await jest.advanceTimersByTimeAsync(20)

      expect(server.hasClosedLastSocket()).toBe(true)
      expect(server.clients()).toHaveLength(0)
      expect(closed).toHaveBeenCalledTimes(1)
      expect(jest.getTimerCount()).toBe(0)
    })

    it('does not deliver the rest of an old message after a handler stops realtime', async () => {
      const server = createSocketServer()
      const realtime = createRealtime()
      const oldHandler = jest.fn()
      const newHandler = jest.fn()
      realtime.subscribe(event, type, () => {
        realtime.stop()
        realtime.subscribe(event, type, newHandler)
      })
      realtime.subscribe(event, type, oldHandler)
      await jest.advanceTimersByTimeAsync(20)

      server.emitMessage(event, payload)
      await jest.advanceTimersByTimeAsync(20)

      expect(server.clients()).toHaveLength(1)
      expect(server.onconnect).toHaveBeenCalledTimes(2)
      expect(oldHandler).not.toHaveBeenCalled()
      expect(newHandler).not.toHaveBeenCalled()
      server.emitMessage(event, payload)
      await jest.advanceTimersByTimeAsync(20)
      expect(newHandler).toHaveBeenCalledWith(doc)
    })
  })

  describe('with sharedDriveId', () => {
    it('creates a WebSocket using the shared drive URL when provided', async () => {
      const createWebSocket = jest.fn()
      const sharedDriveId = 'drive-123'
      const sharedDriveWsURI =
        defaultClientUri.replace(/^http/, 'ws') +
        `sharings/drives/${sharedDriveId}/realtime`

      createSocketServer({ wsuri: sharedDriveWsURI })
      const realtime = createRealtime({ createWebSocket, sharedDriveId })

      const handler = jest.fn()
      realtime.subscribe(event, type, handler)

      await waitFor(() =>
        expect(createWebSocket).toHaveBeenCalledWith(sharedDriveWsURI, protocol)
      )
    })

    it('appends background=true to the shared drive URL for background connections', async () => {
      const createWebSocket = jest.fn()
      const sharedDriveId = 'drive-123'
      const sharedDriveWsURI =
        defaultClientUri.replace(/^http/, 'ws') +
        `sharings/drives/${sharedDriveId}/realtime?background=true`

      createSocketServer({ wsuri: sharedDriveWsURI })
      const realtime = createRealtime({
        createWebSocket,
        sharedDriveId,
        background: true
      })

      const handler = jest.fn()
      realtime.subscribe(event, type, handler)

      await waitFor(() =>
        expect(createWebSocket).toHaveBeenCalledWith(sharedDriveWsURI, protocol)
      )
    })
  })

  describe('cozy-client events', () => {
    describe('login', () => {
      it('should authenticate again', async () => {
        const client = createCozyClient()
        const server = createSocketServer()
        const realtime = createRealtime({ client })

        const handler = jest.fn()
        realtime.subscribe(event, type, undefined, handler)

        await realtime.waitForSocketReady()
        client.emit('login')

        await waitFor(() => {
          expect(server.onauth).toHaveBeenCalledTimes(2)
          expect(server.onsubscribe).toHaveBeenCalledTimes(2)
        })
      })
    })

    describe('logout', () => {
      it('should close the socket', async () => {
        const client = createCozyClient()
        const server = createSocketServer()
        const realtime = createRealtime({ client })

        const handler = jest.fn()
        realtime.subscribe(event, type, undefined, handler)

        await realtime.waitForSocketReady()
        client.emit('logout')

        await waitFor(() => expect(server.hasClosedLastSocket()).toBeTruthy())
      })
    })

    describe('tokenRefreshed', () => {
      it('has nothing to do', () => {
        expect(true).toEqual(true)
      })
    })
  })

  describe('socket events', () => {
    describe('error', () => {
      it('should restart a connected socket', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn()
        realtime.subscribe(event, type, undefined, handler)

        await realtime.waitForSocketReady()
        server.simulate('error')

        await waitFor(() => expect(server.onconnect).toHaveBeenCalledTimes(2))
      })

      it('should restart a connecting socket', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn()
        realtime.subscribe(event, type, undefined, handler)
        server.simulate('error')

        await realtime.waitForSocketReady()

        expect(server.hasClosedLastSocket()).toBeFalsy()
      })

      it('should not connect a non connected socket', async () => {
        const server = createSocketServer()
        createRealtime()

        server.simulate('error')

        expect(server.onconnect).not.toHaveBeenCalled()
      })
    })

    describe('close', () => {
      it('should  try to reconnect', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()

        const handler = jest.fn()
        realtime.subscribe(event, type, undefined, handler)

        await realtime.waitForSocketReady()
        server.lastOpenedSocket.close()

        await waitFor(() => expect(server.onconnect).toHaveBeenCalledTimes(2))
      })
    })
  })

  describe('network conditions', () => {
    describe('offline when connecting', () => {
      it('should connect as soon as possible', async () => {
        const realtime = createRealtime()

        const handler = jest.fn()
        realtime.subscribe(event, type, undefined, handler)

        // Force retry manager into waiting state instead of relying on timing
        realtime.retryManager.onFailure()
        realtime.retryManager.onFailure()

        // Verify it's in waiting state
        await waitFor(() => expect(realtime.retryManager.waiting).toBeTruthy())

        const server = createSocketServer()
        await realtime.waitForSocketReady()

        expect(server.onconnect).toHaveBeenCalled()
      })
    })

    describe('connection concurrency', () => {
      it('should not start two concurrent connections', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()
        const handler = jest.fn()
        realtime.subscribe(event, type, undefined, handler)
        await realtime.waitForSocketReady()

        // makes the reconnect wait
        realtime.retryManager.onFailure()
        realtime.retryManager.onFailure()
        realtime.retryManager.onFailure()
        realtime.retryManager.onFailure()
        realtime.retryManager.onFailure()
        realtime.onWebSocketError()

        // wait until the pending reconnect is in a waiting state
        await waitFor(() => expect(realtime.retryManager.waiting).toBeTruthy())

        // reconnect before the previous connection finishes to wait
        realtime.onOnline()
        await realtime.waitForSocketReady()

        expect(server.onconnect).toHaveBeenCalledTimes(2)
      })
    })

    describe('on becoming online', () => {
      it('reconnects', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()
        const handler = jest.fn()
        realtime.subscribe(event, type, undefined, handler)
        await realtime.waitForSocketReady()

        window.dispatchEvent(new Event('online'))

        await realtime.waitForSocketReady()
        expect(server.onconnect).toHaveBeenCalledTimes(2)
      })

      it('reconnects immediatly', async () => {
        const server = createSocketServer()
        const realtime = createRealtime()
        const handler = jest.fn()
        realtime.subscribe(event, type, undefined, handler)
        await realtime.waitForSocketReady()

        realtime.retryManager.onFailure()
        realtime.retryManager.onFailure()
        realtime.retryManager.onFailure()
        realtime.retryManager.onFailure()
        window.dispatchEvent(new Event('online'))

        await waitFor(() => expect(server.onconnect).toHaveBeenCalledTimes(2))
      })
    })

    describe('on visibility change', () => {
      describe('when the page is visible', () => {
        it('connect immediately if it was waiting for connection', async () => {
          const server = createSocketServer()
          const realtime = createRealtime()
          const handler = jest.fn()
          realtime.subscribe(event, type, undefined, handler)
          await realtime.waitForSocketReady()

          // makes the reconnect wait
          realtime.retryManager.onFailure()
          realtime.retryManager.onFailure()
          realtime.retryManager.onFailure()
          realtime.retryManager.onFailure()
          realtime.retryManager.onFailure()
          realtime.retryManager.onFailure()
          realtime.onWebSocketClose()

          // wait until the pending reconnect is in a waiting state
          await waitFor(() =>
            expect(realtime.retryManager.waiting).toBeTruthy()
          )

          window.dispatchEvent(new Event('visibilitychange'))

          await waitFor(() => expect(server.onconnect).toHaveBeenCalledTimes(2))
        })
      })
    })
  })

  describe('background reconnection give-up', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it.each([true, false])(
      'only gives up at the retry limit in background mode (background=%s)',
      async background => {
        const server = createSocketServer()
        const realtime = createRealtime({ background })
        const closed = jest.fn()
        realtime.on('close', closed)
        realtime.start()
        await jest.advanceTimersByTimeAsync(20)

        for (
          let attempt = 0;
          attempt <= maxBackgroundConnectionAttempts;
          attempt++
        ) {
          expect(server.clients()).toHaveLength(1)
          server.lastOpenedSocket.close()
          const wait =
            attempt === 0 ? 0 : baseWaitAfterFirstFailure * 2 ** (attempt - 1)
          await jest.advanceTimersByTimeAsync(wait + 20)
        }

        expect(server.clients()).toHaveLength(background ? 0 : 1)
        expect(server.onconnect).toHaveBeenCalledTimes(
          maxBackgroundConnectionAttempts + (background ? 1 : 2)
        )
        expect(closed).toHaveBeenCalledTimes(background ? 1 : 0)
        if (background) expect(jest.getTimerCount()).toBe(0)
      }
    )
  })
})
