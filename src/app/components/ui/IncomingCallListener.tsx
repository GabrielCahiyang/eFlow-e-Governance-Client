import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { Phone, PhoneOff } from "lucide-react";
import { ActiveCall, subscribeToIncomingCalls, declineCall } from "../../services/callService";
import { CallModal } from "./CallModal";
import { useToast } from "./Toast";
import { readableUiError } from "../../shared/userFacingError";

export function IncomingCallListener({ userId }: { userId?: string }) {
  const { toast } = useToast();
  const [incoming, setIncoming] = useState<ActiveCall | null>(null);
  const [activeCall, setActiveCall] = useState<ActiveCall | null>(null);

  useEffect(() => {
    if (!userId) return;
    const unsub = subscribeToIncomingCalls(userId, setIncoming);
    return unsub;
  }, [userId]);

  const handleAccept = () => {
    setActiveCall(incoming);
    setIncoming(null);
  };

  const handleDecline = () => {
    const target = incoming;
    setIncoming(null);
    if (target) {
      void declineCall(target.id).catch((reason) => {
        toast(readableUiError(reason, "Could not decline the incoming call.", "write"), "error");
      });
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <>
      {incoming && (
        <div className="fixed bottom-20 lg:bottom-4 left-3 right-3 sm:left-auto sm:right-4 sm:w-[280px] z-[9600] bg-white rounded-xl border border-neutral-200 shadow-xl p-4">
          <div className="text-[12px] text-neutral-400 mb-1">
            Incoming {incoming.callType} call
          </div>
          <div className="text-[14px] font-semibold text-neutral-800 mb-3">
            {incoming.callerName}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleAccept}
              className="flex-1 min-h-[44px] sm:min-h-[36px] rounded-lg bg-emerald-600 text-white flex items-center justify-center gap-2 text-[13px] font-medium hover:bg-emerald-700"
            >
              <Phone size={14} /> Accept
            </button>
            <button
              type="button"
              onClick={handleDecline}
              className="flex-1 min-h-[44px] sm:min-h-[36px] rounded-lg bg-red-600 text-white flex items-center justify-center gap-2 text-[13px] font-medium hover:bg-red-700"
            >
              <PhoneOff size={14} /> Decline
            </button>
          </div>
        </div>
      )}

      {activeCall && (
        <CallModal call={activeCall} isCaller={false} onClose={() => setActiveCall(null)} />
      )}
    </>,
    document.body,
  );
}

export default IncomingCallListener;
