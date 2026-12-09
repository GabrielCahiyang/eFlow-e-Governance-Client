import { WorkspaceTooltip } from "./workspace/WorkspaceTooltip";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, PhoneOff, Mic, MicOff, Video, VideoOff } from "lucide-react";
import {
  ActiveCall,
  WebRTCSession,
  getLocalMedia,
  answerCall,
  endCall,
} from "../../services/callService";
import { useToast } from "./Toast";
import { readableUiError } from "../../shared/userFacingError";

export function CallModal({
  call,
  isCaller,
  onClose,
}: {
  call: ActiveCall;
  isCaller: boolean;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const sessionRef = useRef<WebRTCSession | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const closedRef = useRef(false);
  const [muted, setMuted] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);
  const [connected, setConnected] = useState(false);
  const [callError, setCallError] = useState("");

  const closeCall = () => {
    if (closedRef.current) return;
    closedRef.current = true;
    localStreamRef.current?.getTracks().forEach((t) => t.stop());
    localStreamRef.current = null;
    const session = sessionRef.current;
    sessionRef.current = null;
    if (session) {
      session.hangup();
    } else {
      void endCall(call.id).catch(() => {});
      onClose();
    }
  };

  useEffect(() => {
    let active = true;
    closedRef.current = false;

    const setup = async () => {
      try {
        const localStream = await getLocalMedia(call.callType);
        if (!active) {
          localStream.getTracks().forEach((t) => t.stop());
          return;
        }
        localStreamRef.current = localStream;
        if (localVideoRef.current) localVideoRef.current.srcObject = localStream;

        const session = new WebRTCSession(call.id, isCaller);
        sessionRef.current = session;
        session.onRemoteStream = (stream) => {
          if (!active) return;
          if (remoteVideoRef.current) remoteVideoRef.current.srcObject = stream;
          setConnected(true);
        };
        session.onHangup = () => {
          void endCall(call.id).catch(() => {});
          if (active) onClose();
        };

        await session.start(localStream);
        if (!isCaller) await answerCall(call.id);
      } catch (reason) {
        if (!active) return;
        const message = readableUiError(
          reason,
          "Could not start the call. Check microphone or camera permissions and try again.",
          "write",
        );
        setCallError(message);
        toast(message, "error");
      }
    };

    void setup();

    return () => {
      active = false;
      localStreamRef.current?.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
      sessionRef.current?.hangup();
      sessionRef.current = null;
    };
  }, [call.id, call.callType, isCaller, onClose, toast]);

  const toggleMute = () => {
    const stream = localVideoRef.current?.srcObject as MediaStream;
    stream?.getAudioTracks().forEach((t) => (t.enabled = muted));
    setMuted(!muted);
  };

  const toggleCamera = () => {
    const stream = localVideoRef.current?.srcObject as MediaStream;
    stream?.getVideoTracks().forEach((t) => (t.enabled = cameraOff));
    setCameraOff(!cameraOff);
  };

  const otherPersonName = isCaller ? call.calleeName : call.callerName;

  const modal = (
    <div className="fixed inset-0 bg-neutral-900 z-[9500] flex flex-col items-center justify-center">
      {call.callType === "video" ? (
        <>
          <video
            ref={remoteVideoRef}
            autoPlay
            playsInline
            className="absolute inset-0 w-full h-full object-cover"
          />
          <video
            ref={localVideoRef}
            autoPlay
            playsInline
            muted
            className="absolute bottom-24 right-4 w-28 h-40 rounded-xl object-cover border border-white/20"
          />
        </>
      ) : (
        <div className="flex flex-col items-center">
          <div className="w-24 h-24 rounded-full bg-neutral-700 text-white flex items-center justify-center text-[28px] font-semibold mb-4">
            {otherPersonName?.[0] || "?"}
          </div>
          <video ref={localVideoRef} autoPlay playsInline muted className="hidden" />
        </div>
      )}

      <div className="absolute top-8 text-white text-center px-4">
        <div className="text-[16px] font-medium">{otherPersonName}</div>
        <div className="text-[12px] text-white/60">
          {callError ? "Call failed" : connected ? "Connected" : "Connecting\u2026"}
        </div>
      </div>

      {callError && (
        <div
          role="alert"
          className="relative z-10 mt-6 mx-4 max-w-md rounded-xl border border-red-400/40 bg-red-950/90 px-4 py-3 text-center text-[13px] text-red-100 shadow-lg"
        >
          <div className="flex items-center justify-center gap-2 font-semibold text-white mb-1">
            <AlertCircle size={16} aria-hidden="true" />
            Unable to connect call
          </div>
          <p className="m-0 text-red-100/90">{callError}</p>
        </div>
      )}

      <div className="absolute bottom-8 flex items-center gap-4">
        <WorkspaceTooltip content={muted ? "Unmute microphone" : "Mute microphone"}>
          <button
            type="button"
            aria-label={muted ? "Unmute microphone" : "Mute microphone"}
            disabled={Boolean(callError)}
            onClick={toggleMute}
            className="w-12 h-12 rounded-full bg-white/10 text-white flex items-center justify-center hover:bg-white/20 disabled:opacity-40"
          >
            {muted ? <MicOff size={20} /> : <Mic size={20} />}
          </button>
        </WorkspaceTooltip>
        {call.callType === "video" && (
          <WorkspaceTooltip content={cameraOff ? "Turn camera on" : "Turn camera off"}>
            <button
              type="button"
              aria-label={cameraOff ? "Turn camera on" : "Turn camera off"}
              disabled={Boolean(callError)}
              onClick={toggleCamera}
              className="w-12 h-12 rounded-full bg-white/10 text-white flex items-center justify-center hover:bg-white/20 disabled:opacity-40"
            >
              {cameraOff ? <VideoOff size={20} /> : <Video size={20} />}
            </button>
          </WorkspaceTooltip>
        )}
        <WorkspaceTooltip content={callError ? "Close call window" : "End call"}>
          <button
            type="button"
            aria-label={callError ? "Close call window" : "End call"}
            onClick={closeCall}
            className="w-12 h-12 rounded-full bg-red-600 text-white flex items-center justify-center hover:bg-red-700"
          >
            <PhoneOff size={20} />
          </button>
        </WorkspaceTooltip>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}

export default CallModal;
