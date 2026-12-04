import React, { useState } from 'react'
import { Navigate, Route } from 'react-router-dom'

import { BarComponent, BarProvider } from 'cozy-bar'
import { useQuery } from 'cozy-client'
import { isFlagshipApp } from 'cozy-device-helper'
import flag from 'cozy-flags'
import { useWebviewIntent } from 'cozy-intent'
import minilog from 'cozy-minilog'
import { SearchDialog } from 'cozy-search'
import { Layout } from 'cozy-ui/transpiled/react/Layout'
import Spinner from 'cozy-ui/transpiled/react/Spinner'
import useBreakpoints from 'cozy-ui/transpiled/react/providers/Breakpoints'

import ReloadFocus from './ReloadFocus'

import { AssistantMobileWrapper } from '@/components/Assistant/AssistantMobileWrapper'
import AssistantRedirect from '@/components/AssistantRedirect'
import { BackgroundContainer } from '@/components/BackgroundContainer'
import BackupNotification from '@/components/BackupNotification/BackupNotification'
import DefaultRedirectionSnackbar from '@/components/DefaultRedirectionSnackbar/DefaultRedirectionSnackbar'
import Failure from '@/components/Failure'
import FooterLogo from '@/components/FooterLogo/FooterLogo'
import HeroHeader from '@/components/HeroHeader'
import Home from '@/components/Home'
import IntentRedirect from '@/components/IntentRedirect'
import { Konnector } from '@/components/Konnector'
import { MainView } from '@/components/MainView'
import MoveModal from '@/components/MoveModal'
import { PersonalizationWrapper } from '@/components/Personalization/PersonalizationWrapper'
import SectionDialog from '@/components/Sections/SectionDialog'
import { formatShortcuts } from '@/components/Shortcuts/utils'
import StoreRedirection from '@/components/StoreRedirection'
import { useFetchInitialData } from '@/hooks/useFetchInitialData'
import { SentryRoutes } from '@/lib/sentry'
import {
  mkHomeMagicFolderConn,
  mkHomeCustomShorcutsConn,
  mkHomeCustomShorcutsDirConn
} from '@/queries'

import '../flags'

import IconCozyHome from '@/components/Icons/IconCozyHome'
import WorkplaceText from '@/components/Icons/WorkplaceText'

import { Sprite } from '@linagora/twake-icons'

window.flag = window.flag || flag
window.minilog = minilog

const App = () => {
  const { isMobile } = useBreakpoints()
  const [contentWrapper, setContentWrapper] = useState(undefined)

  const [didInit, setDidInit] = useState(false)
  const webviewIntent = useWebviewIntent()

  const homeMagicFolderConn = mkHomeMagicFolderConn()
  const { data: magicFolder } = useQuery(
    homeMagicFolderConn.query,
    homeMagicFolderConn
  )
  const magicHomeFolderId = magicFolder?.[0]?._id

  const homeShortcutsDirConn = mkHomeCustomShorcutsDirConn({
    currentFolderId: magicHomeFolderId
  })
  const canHaveShortcuts = !!magicHomeFolderId
  const { data: folders } = useQuery(homeShortcutsDirConn.query, {
    ...homeShortcutsDirConn.options,
    enabled: canHaveShortcuts
  })
  const customHomeShortcutsConn = mkHomeCustomShorcutsConn(
    folders && folders.map(folder => folder._id)
  )
  const { data: customHomeShortcuts } = useQuery(
    customHomeShortcutsConn.query,
    {
      ...customHomeShortcutsConn,
      enabled: Boolean(folders && folders.length > 0)
    }
  )
  const shortcutsDirectories = canHaveShortcuts
    ? formatShortcuts(folders, customHomeShortcuts)
    : null

  const { isFetching, hasError } = useFetchInitialData()

  const showAssistantForMobile = isFlagshipApp()
    ? flag('cozy.searchbar.enabled-for-flagship')
    : flag('cozy.searchbar.enabled') && isMobile

  if (
    !didInit &&
    !hasError &&
    !isFetching &&
    shortcutsDirectories !== undefined
  ) {
    if (webviewIntent) {
      webviewIntent.call('hideSplashScreen')
    }

    if (!webviewIntent && process.env.PUBLIC_SIMULATE_FLAGSHIP) {
      document.getElementById('splashscreen').style.display = 'none'
    }
    setDidInit(true)
  }

  return (
    <BarProvider>
      {/* u-bg-white avoids mix-blend-mode from home-custom-background to be linked to the background color of the body. Must not be responsive to the theme. */}
      <Layout monoColumn className="u-bg-white">
        <BarComponent
          searchOptions={{ enabled: false }}
          appIcon={IconCozyHome}
          appTextIcon={() => (
            <WorkplaceText style={{ height: 26, marginTop: 5 }} />
          )}
          componentsProps={{
            Wrapper: { className: 'u-elevation-0 u-bg-transparent' },
            BarLeft: { noCozyHome: !isMobile }
          }}
        />
        <BackgroundContainer />
        <ReloadFocus />
        <MainView>
          <BackupNotification />
          <div
            className="u-flex u-flex-column u-flex-content-start u-flex-content-stretch u-w-100 u-pos-relative u-m-auto"
            ref={didInit ? div => setContentWrapper(div) : null}
          >
            <MoveModal />
            <HeroHeader />
            {hasError && (
              <main className="u-flex u-flex-items-center u-flex-justify-center">
                <Failure errorType="initial" />
              </main>
            )}
            {isFetching && (
              <main className="u-flex u-flex-items-center u-flex-justify-center">
                <Spinner size="xxlarge" />
              </main>
            )}
            {!isFetching && (
              <>
                <SentryRoutes>
                  <Route
                    path="/connected"
                    element={
                      <Home
                        wrapper={contentWrapper}
                        shortcutsDirectories={shortcutsDirectories}
                      />
                    }
                  >
                    <Route path="search" element={<SearchDialog />} />

                    <Route path=":konnectorSlug/*" element={<Konnector />} />

                    <Route path="categories/*">
                      <Route
                        path=":type/:category"
                        element={<SectionDialog />}
                      />
                    </Route>

                    <Route path="providers" element={<StoreRedirection />} />
                    <Route
                      path="providers/:category"
                      element={<StoreRedirection />}
                    />
                  </Route>

                  <Route
                    path="/connected/assistant/:conversationId"
                    element={<AssistantRedirect />}
                  />
                  <Route path="/redirect" element={<IntentRedirect />} />

                  <Route path="*" element={<Navigate to="connected" />} />
                </SentryRoutes>
              </>
            )}
            <Sprite />
          </div>
          <FooterLogo />
        </MainView>
        {showAssistantForMobile && <AssistantMobileWrapper />}
        {flag('home.wallpaper-personalization.enabled') && (
          <PersonalizationWrapper />
        )}
        {isFlagshipApp() && <DefaultRedirectionSnackbar />}
      </Layout>
    </BarProvider>
  )
}

export default App
