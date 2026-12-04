import React, { useEffect } from 'react'
import { useParams } from 'react-router-dom'

import { generateWebLink, useClient } from 'cozy-client'
import Spinner from 'cozy-ui/transpiled/react/Spinner'

/**
 * The assistant moved to the Assistant app, which opens a conversation on
 * the same route: the links to the assistant of Home open it there.
 */
const AssistantRedirect = () => {
  const client = useClient()
  const { conversationId } = useParams()

  useEffect(() => {
    window.location.replace(
      generateWebLink({
        pathname: '/',
        cozyUrl: new URL(client.getStackClient().uri).origin,
        slug: 'assistant',
        hash: `/assistant/${conversationId}`,
        subDomainType: client.getInstanceOptions().subdomain
      })
    )
  }, [client, conversationId])

  return <Spinner size="xxlarge" middle />
}

export default AssistantRedirect
