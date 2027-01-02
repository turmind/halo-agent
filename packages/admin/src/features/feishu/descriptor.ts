import { Building2 } from 'lucide-react'
import type { AdminChannelDescriptor } from '@/features/channels/registry'
import { FeishuSettings } from './feishu-settings'

export const feishuAdminDescriptor: AdminChannelDescriptor = {
  id: 'feishu',
  label: 'channels.feishu',
  Icon: Building2,
  Component: FeishuSettings,
}
