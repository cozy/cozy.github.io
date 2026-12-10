import { Server } from 'mock-socket'

import CozyClient from 'cozy-client'

import RealtimePlugin from './RealtimePlugin'

let client

beforeEach(() => {
  client = new CozyClient({
    uri: 'http://cozy.tools:8080',
    token: 'fake-token'
  })
})

it('should attach to the client under the `realtime` plugin name', () => {
  expect(client.plugins.realtime).toBeUndefined()
  client.registerPlugin(RealtimePlugin)
  expect(client.plugins.realtime).toBeInstanceOf(RealtimePlugin)
})

it('should expose the same API as CozyRealtime', () => {
  client.registerPlugin(RealtimePlugin)
  expect(client.plugins.realtime.subscribe).toBeInstanceOf(Function)
  expect(client.plugins.realtime.unsubscribe).toBeInstanceOf(Function)
  expect(client.plugins.realtime.unsubscribeAll).toBeInstanceOf(Function)
  expect(client.plugins.realtime.sendNotification).toBeInstanceOf(Function)
})

it('should login/logout correctly', async () => {
  client = new CozyClient({})
  client.registerPlugin(RealtimePlugin)

  const onLogin = jest.fn()
  const onLogout = jest.fn()
  client.on('plugin:realtime:login', onLogin)
  client.on('plugin:realtime:logout', onLogout)
  expect(client.plugins.realtime.realtime).toBeNull()
  await client.login({
    uri: 'http://cozy.tools:8080',
    token: 'fake-token'
  })
  expect(client.plugins.realtime.realtime).not.toBeNull()
  expect(onLogin).toHaveBeenCalledTimes(1)
  expect(onLogout).toHaveBeenCalledTimes(0)
  await client.logout()
  expect(client.plugins.realtime.realtime).toBeNull()
  expect(onLogin).toHaveBeenCalledTimes(1)
  expect(onLogout).toHaveBeenCalledTimes(1)
})

it('stops a connection without subscriptions when the client logs out', async () => {
  const server = new Server('ws://cozy.tools:8080/realtime/')
  jest.useFakeTimers()
  client.registerPlugin(RealtimePlugin)
  const plugin = client.plugins.realtime
  const realtime = plugin.realtime
  const logoutRequest = jest
    .spyOn(client.getStackClient(), 'fetch')
    .mockResolvedValue(null)
  try {
    const onConnection = jest.fn()
    server.on('connection', onConnection)
    plugin.reconnect()
    await jest.advanceTimersByTimeAsync(20)
    expect(server.clients()).toHaveLength(1)

    await client.logout()
    await jest.advanceTimersByTimeAsync(20)
    expect(plugin.realtime).toBeNull()
    expect(server.clients()).toHaveLength(0)

    window.dispatchEvent(new Event('online'))
    await jest.advanceTimersByTimeAsync(20)
    expect(onConnection).toHaveBeenCalledTimes(1)
    expect(server.clients()).toHaveLength(0)
  } finally {
    logoutRequest.mockRestore()
    realtime.stop()
    server.stop()
    jest.useRealTimers()
  }
})

it('should pass the given createWebSocket function on login', async () => {
  const createWebSocket = jest.fn()

  client = new CozyClient({})
  client.registerPlugin(RealtimePlugin, { createWebSocket })

  await client.login({
    uri: 'http://cozy.tools:8080',
    token: 'fake-token'
  })
  expect(client.plugins.realtime.realtime).not.toBeNull()
  expect(client.plugins.realtime.createWebSocket).toBe(createWebSocket)
})

it('throws user friendly errors when trying to use the realtime while logged out', async () => {
  const errorMessage =
    'Unable to use realtime while cozy-client is not logged in'
  client = new CozyClient({})
  client.registerPlugin(RealtimePlugin)
  expect(() => client.plugins.realtime.subscribe()).toThrow(errorMessage)
  expect(() => client.plugins.realtime.unsubscribe()).toThrow(errorMessage)
  expect(() => client.plugins.realtime.unsubscribeAll()).toThrow(errorMessage)

  await client.login({
    uri: 'http://cozy.tools:8080',
    token: 'fake-token'
  })
  expect(() => client.plugins.realtime.subscribe()).not.toThrow(errorMessage)
  expect(() => client.plugins.realtime.unsubscribe()).not.toThrow(errorMessage)
  expect(() => client.plugins.realtime.unsubscribeAll()).not.toThrow(
    errorMessage
  )
})
