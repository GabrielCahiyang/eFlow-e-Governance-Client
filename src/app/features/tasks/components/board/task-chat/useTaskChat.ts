import { useEffect, useRef, useState } from 'react';
import { useToast } from '../../../../../components/ui/Toast';
import { readableUiError } from '../../../../../shared/userFacingError';
import { getChannelForTask, markChannelRead, sendMessageWithMentions, subscribeToChannelMessages, updateMessageContent, type ChatMessage } from '../../../../../services/chatService';
import { parseMessage } from './messageCodec';

export function useTaskChat(taskId: string, currentUserId?: string, currentUserName?: string) {
  const { toast } = useToast();
  const [channelId, setChannelId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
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
    getChannelForTask(taskId).then(setChannelId);
  }, [taskId]);

  useEffect(() => {
    if (!channelId) return;
    const unsub = subscribeToChannelMessages(channelId, setMessages);
    if (currentUserId) markChannelRead(channelId, currentUserId);
    return unsub;
  }, [channelId, currentUserId]);

  // Auto-scroll to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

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

  return { activeMoreMenuFor, activeReactionMenuFor, activeReactionTab, channelId, draft, handleSend, handleToggleReaction, messages, messagesEndRef, reactionsModalContent, replyingTo, sending, sendError, setSendError, setActiveMoreMenuFor, setActiveReactionMenuFor, setActiveReactionTab, setDraft, setReactionsModalContent, setReplyingTo };
}
