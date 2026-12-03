import { render, screen } from '@testing-library/react'
import React from 'react'

import Wallpaper from './Wallpaper'

import { useWallpaperContext } from '@/hooks/useWallpaperContext'
import AppLike from '@/test/AppLike'

jest.mock('@/hooks/useWallpaperContext', () => ({
  useWallpaperContext: jest.fn()
}))

const makeContext = data => ({
  data: { wallpaperLink: null, binaryCustomWallpaper: null, ...data },
  setWallpaperLink: jest.fn(),
  returnToDefaultWallpaper: jest.fn(),
  clearCustomWallpaper: jest.fn().mockResolvedValue(),
  saveCustomWallpaper: jest.fn().mockResolvedValue()
})

const setup = context => {
  useWallpaperContext.mockReturnValue(context)
  return render(
    <AppLike>
      <Wallpaper />
    </AppLike>
  )
}

const selectedCards = () =>
  screen
    .getAllByRole('button', { pressed: true })
    .map(button => button.textContent)

describe('Wallpaper', () => {
  it('renders each wallpaper as a button that can be focused', () => {
    setup(makeContext())
    const card = screen.getByRole('button', { name: /Orbital Blue/ })
    card.focus()
    expect(card).toHaveFocus()
  })

  it('frames the default wallpaper when there is no custom wallpaper', () => {
    setup(makeContext())
    expect(selectedCards()).toEqual(['Twake Default'])
  })

  it('frames the Import card when an imported image is the wallpaper (after a remount)', () => {
    setup(makeContext({ binaryCustomWallpaper: 'blob:http://cozy/123' }))
    expect(selectedCards()).toEqual(['Import'])
    expect(
      screen.getByRole('button', { name: 'Remove the imported wallpaper' })
    ).toBeInTheDocument()
  })

  it('frames a preset wallpaper chosen from its link', () => {
    setup(
      makeContext({
        wallpaperLink: '/assets/backgrounds/bg_twp_orbitalblue.jpg'
      })
    )
    expect(selectedCards()).toEqual(['Orbital Blue'])
  })
})
