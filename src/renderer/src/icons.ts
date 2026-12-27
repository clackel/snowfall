import { File, FileArchive, FileText, Image, Music, Package, Video } from 'lucide-react'
import type { ComponentType } from 'react'
import type { Category } from '@shared/types'

export type Icon = ComponentType<{ size?: number; strokeWidth?: number }>
export const CATEGORY_ICON: Record<Category, Icon> = {
  video: Video, audio: Music, image: Image, document: FileText, archive: FileArchive, program: Package, other: File
}
