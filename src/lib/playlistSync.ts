type PlaylistRecord = Record<string, unknown>;

export function mergePlaylistEdit(remote: PlaylistRecord, base: PlaylistRecord, edited: PlaylistRecord): PlaylistRecord {
  const changedFields = Object.entries(edited).filter(([key, value]) =>
    JSON.stringify(value) !== JSON.stringify(base[key])
  );
  const merged = { ...remote, ...Object.fromEntries(changedFields) };

  const remoteSource = remote.savedFrom as { snapshotAt?: number } | undefined;
  const editedSource = edited.savedFrom as { snapshotAt?: number } | undefined;
  if (remoteSource || editedSource) {
    // A followed playlist's title and membership come from one owner snapshot.
    const snapshot = editedSource && (!remoteSource || (editedSource.snapshotAt ?? 0) > (remoteSource.snapshotAt ?? 0))
      ? edited : remote;
    return { ...merged, title: snapshot.title, description: snapshot.description, artworkUrl: snapshot.artworkUrl,
      trackIds: snapshot.trackIds, savedFrom: snapshot.savedFrom, updatedAt: snapshot.updatedAt };
  }

  if (Array.isArray(remote.trackIds) && Array.isArray(base.trackIds) && Array.isArray(edited.trackIds)) {
    // Apply this device's membership changes to the latest playlist.
    const baselineIds = new Set(base.trackIds);
    const editedIds = new Set(edited.trackIds);
    const kept = remote.trackIds.filter(id => !baselineIds.has(id) || editedIds.has(id));
    const added = edited.trackIds.filter(id => !baselineIds.has(id));
    merged.trackIds = [...new Set([...kept, ...added])];
  }

  return merged;
}
