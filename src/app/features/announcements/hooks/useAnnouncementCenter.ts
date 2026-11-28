import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../../../contexts/AuthContext';
import { useToast } from '../../../components/ui/Toast';
import { readableUiError } from '../../../shared/userFacingError';
import { markAnnouncementRead, subscribeToMyAnnouncements, type AnnouncementForUser } from '../../../services/announcementService';

export function useAnnouncementCenter() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [items, setItems] = useState<AnnouncementForUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [markingReadId, setMarkingReadId] = useState<string | null>(null);
  const [readIds, setReadIds] = useState<Set<string>>(() => new Set());
  const [failedReadId, setFailedReadId] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "unread" | "read">("all");
  const [audienceFilter, setAudienceFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedAnnouncement, setSelectedAnnouncement] = useState<AnnouncementForUser | null>(null);

  useEffect(() => {
    if (!user?.id) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    const unsub = subscribeToMyAnnouncements(
      user.id,
      (a) => {
        setItems(a);
        setLoadError(null);
        setLoading(false);
      },
      (err) => {
        const message = readableUiError(err, 'Could not load announcements.', 'read');
        setLoadError(message);
        setError(message);
        setLoading(false);
        toast(message, 'error');
      },
    );
    return unsub;
  }, [user?.id, toast]);

  const unreadList = useMemo(() => items.filter((a) => !a.readAt && !readIds.has(a.id)), [items, readIds]);
  const readList = useMemo(() => items.filter((a) => Boolean(a.readAt) || readIds.has(a.id)), [items, readIds]);

  const filteredItems = useMemo(() => {
    let list = items;
    if (filter === "unread") list = unreadList;
    if (filter === "read") list = readList;
    if (audienceFilter !== "all") {
      list = list.filter((a) => a.audience === audienceFilter);
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter(
        (a) => a.title.toLowerCase().includes(q) || a.body.toLowerCase().includes(q)
      );
    }
    return list;
  }, [items, filter, unreadList, readList, audienceFilter, searchQuery]);

  const openAnnouncement = useCallback(async (a: AnnouncementForUser) => {
    setSelectedAnnouncement(a);
    setFailedReadId(null);
    if (!a.readAt && !readIds.has(a.id) && user?.id) {
      setMarkingReadId(a.id);
      setError(null);
      try {
        await markAnnouncementRead(user.id, a.id);
        const now = Date.now();
        setReadIds((prev) => {
          const next = new Set(prev);
          next.add(a.id);
          return next;
        });
        setItems((prev) => prev.map((entry) => (entry.id === a.id && !entry.readAt ? { ...entry, readAt: now } : entry)));
        setSelectedAnnouncement((prev) => (prev && prev.id === a.id && !prev.readAt ? { ...prev, readAt: now } : prev));
      } catch (err) {
        setFailedReadId(a.id);
        const message = readableUiError(err, 'Could not mark announcement as read.');
        setError(message);
        toast(message, 'error');
      } finally {
        setMarkingReadId((current) => (current === a.id ? null : current));
      }
    }
  }, [readIds, toast, user?.id]);

  const markAllRead = useCallback(async () => {
    if (!user?.id || markingAll || unreadList.length === 0) return;
    setMarkingAll(true);
    setError(null);
    const targetIds = unreadList.map((a) => a.id);
    try {
      for (const id of targetIds) {
        await markAnnouncementRead(user.id, id);
      }
      const now = Date.now();
      setReadIds((prev) => {
        const next = new Set(prev);
        targetIds.forEach((id) => next.add(id));
        return next;
      });
      setItems((prev) => prev.map((entry) => (targetIds.includes(entry.id) && !entry.readAt ? { ...entry, readAt: now } : entry)));
      toast('All announcements marked as read.', 'success');
    } catch (err) {
      const message = readableUiError(err, 'Could not mark all announcements as read.');
      setError(message);
      toast(message, 'error');
    } finally {
      setMarkingAll(false);
    }
  }, [markingAll, toast, unreadList, user?.id]);

  return {
    audienceFilter,
    error,
    failedReadId,
    filter,
    filteredItems,
    items,
    loadError,
    loading,
    markAllRead,
    markingAll,
    markingReadId,
    openAnnouncement,
    readIds,
    readList,
    searchQuery,
    selectedAnnouncement,
    setAudienceFilter,
    setFilter,
    setSearchQuery,
    setSelectedAnnouncement,
    unreadList,
  };
}
