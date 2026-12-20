import { useEffect, useRef, useState } from 'react';
import { useToast } from '../../../../../components/ui/Toast';
import { readableUiError } from '../../../../../shared/userFacingError';
import { getChannelForTask, markChannelRead, readTaskMessages, sendMessageWithMentions, subscribeToChannelMessages, updateMessageContent, type ChatMessage } from '../../../../../services/chatService';
import { parseMessage } from './messageCodec';

export function useTaskChat(taskId: string, currentUserId?: string, currentUserName?: string) {
  const { toast } = useToast();
  const [channelId, setChannelId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const version = useRef(0);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [sendError, setSendError] = useState("");
  const [replyingTo, setReplyingTo] = useState<ChatMessage | null>(null);
  const [activeReactionMenuFor, setActiveReactionMenuFor] = useState<string | null>(null);
  const [activeMoreMenuFor, setActiveMoreMenuFor] = useState<string | null>(null);
  const [reactionsModalContent, setReactionsModalContent] = useState<{
    all: Array<{ name: string; emoji: string }>;
    byEmoji: Record<string, string[]>;
  } | null>(null);
  const [activeReactionTab, setActiveReactionTab] = useState<string>("all");
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    setChannelId(null);
    setMessages([]);
    setLoadingOlder(false);
    setReplyingTo(null);
    setDraft("");
    setHasOlder(false);
    setHistoryError("");
    getChannelForTask(taskId).then(id => { if (active) setChannelId(id); });
    return () => { active = false; ++version.current; };
  }, [taskId, currentUserId]);

  useEffect(() => {
    if (!channelId) return;
    const unsub = subscribeToChannelMessages(channelId, (rows, more) => {
      ++version.current;
      setMessages(rows);
      setHasOlder(more);
      setHistoryError("");
      setLoadingOlder(false);
    }, () => {
      ++version.current;
      setMessages([]);
      setHasOlder(false);
      setLoadingOlder(false);
      setHistoryError("Could not refresh task messages.");
    });
    if (currentUserId) markChannelRead(channelId, currentUserId);
    return unsub;
  }, [channelId, currentUserId]);

  const loadOlder = async () => {
    if (!channelId || !messages[0] || loadingOlder) return;
    const request = version.current;
    setLoadingOlder(true);
    try {
      const page = await readTaskMessages(channelId, messages[0]);
      if (request !== version.current) return;
      setMessages(current => [...page.items, ...current]);
      setHasOlder(page.more);
      setHistoryError("");
    } catch {
      if (request === version.current) setHistoryError("Could not load older messages.");
    } finally {
      if (request === version.current) setLoadingOlder(false);
    }
  };

  // Auto-scroll to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages[messages.length - 1]?.id]);

  const handleSend = async () => {
    if (sending || sendingRef.current || !channelId || !draft.trim() || !currentUserId) return;
    sendingRef.current = true;
    setSending(true);
    setSendError("");
    try {
      let contentToSend = draft;
      if (replyingTo) {
        const payload = {
          text: draft,
          replyToId: replyingTo.id,
          replyToName: replyingTo.senderName,
          replyToText: parseMessage(replyingTo.content).text,
        };
        contentToSend = JSON.stringify(payload);
      }
      await sendMessageWithMentions(channelId, currentUserId, currentUserName || "Someone", contentToSend);
      setDraft("");
      setReplyingTo(null);
    } catch (error) {
      const message = readableUiError(error, "Message could not be sent.", "write");
      setSendError(message);
      toast(message, "error");
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const handleToggleReaction = async (msg: ChatMessage, emoji: string) => {
    const parsed = parseMessage(msg.content);
    const reactions = parsed.reactions || {};
    const users = reactions[emoji] || [];
    const displayName = currentUserName || "Someone";

    let newUsers: string[];
    if (users.includes(displayName)) {
      newUsers = users.filter((u) => u !== displayName);
    } else {
      newUsers = [...users, displayName];
    }

    const newReactions = { ...reactions, [emoji]: newUsers };
    const updatedContent = JSON.stringify({
      ...parsed,
      reactions: newReactions,
    });

    // Optimistic UI Update: update state instantly
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msg.id ? { ...m, content: updatedContent } : m
      )
    );

    try {
      await updateMessageContent(msg.id, updatedContent);
    } catch (err) {
      // Rollback on error
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id ? { ...m, content: msg.content } : m
        )
      );
      toast(readableUiError(err, "Could not update reaction.", "write"), "error");
    }

    setActiveReactionMenuFor(null);
  };

  return { loadOlder, loadingOlder, hasOlder, historyError, activeMoreMenuFor, activeReactionMenuFor, activeReactionTab, channelId, draft, handleSend, handleToggleReaction, messages, messagesEndRef, reactionsModalContent, replyingTo, sending, sendError, setSendError, setActiveMoreMenuFor, setActiveReactionMenuFor, setActiveReactionTab, setDraft, setReactionsModalContent, setReplyingTo };
}
