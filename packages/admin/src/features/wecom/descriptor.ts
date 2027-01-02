import { Briefcase } from 'lucide-react'
import type { AdminChannelDescriptor } from '@/features/channels/registry'
import { WecomSettings } from './wecom-settings'

export const wecomAdminDescriptor: AdminChannelDescriptor = {
  id: 'wecom',
  label: 'channels.wecom',
  Icon: Briefcase,
  Component: WecomSettings,
}
