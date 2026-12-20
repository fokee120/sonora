import React from 'react';
import { UserRound } from 'lucide-react';
import { useCloudAccount } from '../../lib/cloudAccount.js';
import { CachedImage } from './CachedImage.js';

export const profilePhotoId = (viewer: string, subject: string) => 'profile-photo:' + JSON.stringify([viewer, subject]);

type Props = {
  profileId: string;
  picture?: string;
  className?: string;
  initials?: string;
  size?: number;
};

export function ProfilePhoto({ profileId, picture, className, initials, size = 20 }: Props) {
  const viewer = useCloudAccount().profile?.uid;
  const fallback = <span className={className}>{initials || <UserRound size={size}/>}</span>;
  return viewer && profileId
    ? <CachedImage cacheId={profilePhotoId(viewer, profileId)} src={picture} className={className} fallback={fallback}/>
    : fallback;
}
