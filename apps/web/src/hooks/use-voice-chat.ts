/**
 * Voice Chat WebRTC Hook
 *
 * Manages peer-to-peer audio connections using WebRTC.
 * Features:
 * - Automatic peer connection management
 * - Mesh topology for multi-user audio
 * - Mute/unmute control
 * - Speaker on/off control
 * - Graceful cleanup on disconnect
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { Socket } from '@/lib/socket';

import {
  ClientEvents,
  ServerEvents,
  type VoiceAnswerBroadcastPayload,
  type VoiceIceBroadcastPayload,
  type VoiceJoinedPayload,
  type VoiceLeftPayload,
  type VoiceMuteBroadcastPayload,
  type VoiceOfferBroadcastPayload,
  type VoiceParticipant,
  type VoiceParticipantsPayload,
} from '@vessel/contract';

/** WebRTC configuration with public STUN servers */
const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ],
};

/**
 * Voice participant data — the contract's shape, not a local copy.
 * `connectionId` is the hub's per-socket id, the replacement for Socket.io's
 * `socket.id` that voice signalling addresses peers by.
 */
export type { VoiceParticipant };

/** Peer connection with associated state */
interface PeerConnection {
  connection: RTCPeerConnection;
  remoteStream: MediaStream | null;
  connectionId: string;
  userId: string;
  username: string;
  pendingCandidates: RTCIceCandidateInit[];
}

/** Voice chat state */
export interface VoiceChatState {
  isJoined: boolean;
  isJoining: boolean;
  isMuted: boolean;
  isSpeakerOff: boolean;
  participants: VoiceParticipant[];
  error: string | null;
}

/** Voice chat hook return type */
export interface UseVoiceChatReturn extends VoiceChatState {
  joinVoiceChat: () => Promise<void>;
  leaveVoiceChat: () => void;
  toggleMute: () => void;
  toggleSpeaker: () => void;
}

/**
 * Custom hook for WebRTC voice chat functionality
 */
export function useVoiceChat(
  socket: Socket | null,
  workspaceId: string,
): UseVoiceChatReturn {
  // State
  const [isJoined, setIsJoined] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [isSpeakerOff, setIsSpeakerOff] = useState(false);
  const [participants, setParticipants] = useState<VoiceParticipant[]>([]);
  const [error, setError] = useState<string | null>(null);

  // Refs for stable access in callbacks
  const localStreamRef = useRef<MediaStream | null>(null);
  const peerConnectionsRef = useRef<Map<string, PeerConnection>>(new Map());
  const audioElementsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const isMutedRef = useRef(isMuted);
  const isSpeakerOffRef = useRef(isSpeakerOff);
  const connectionIdRef = useRef<string | null>(null);
  const makingOfferRef = useRef<Set<string>>(new Set());

  // Keep refs in sync
  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  useEffect(() => {
    isSpeakerOffRef.current = isSpeakerOff;
  }, [isSpeakerOff]);

  /**
   * Get or create a peer connection for a remote user
   * Returns existing connection if one exists, otherwise creates new one
   */
  const getOrCreatePeerConnection = useCallback(
    (connectionId: string, userId: string, username: string): RTCPeerConnection => {
      // Return existing connection if available
      const existing = peerConnectionsRef.current.get(connectionId);
      if (existing && existing.connection.connectionState !== 'closed') {
        return existing.connection;
      }

      // Close any stale connection
      if (existing) {
        existing.connection.close();
      }

      const pc = new RTCPeerConnection(RTC_CONFIG);

      // Add local audio track to connection
      if (localStreamRef.current) {
        localStreamRef.current.getAudioTracks().forEach((track) => {
          if (localStreamRef.current) {
            pc.addTrack(track, localStreamRef.current);
          }
        });
      }

      // Handle incoming remote track
      pc.ontrack = (event) => {
        const [remoteStream] = event.streams;

        // Store in peer connections
        const peerData = peerConnectionsRef.current.get(connectionId);
        if (peerData) {
          peerData.remoteStream = remoteStream;
        }

        // Create or update audio element for playback
        let audioEl = audioElementsRef.current.get(connectionId);
        if (!audioEl) {
          audioEl = new Audio();
          audioEl.autoplay = true;
          audioElementsRef.current.set(connectionId, audioEl);
        }
        audioEl.srcObject = remoteStream;
        audioEl.muted = isSpeakerOffRef.current;
      };

      // Handle ICE candidates
      pc.onicecandidate = (event) => {
        if (event.candidate && socket) {
          // Spelled out rather than passed straight through: the browser types
          // `candidate` as optional, the contract requires it.
          const init = event.candidate.toJSON();
          socket.emit(ClientEvents.VoiceIce, {
            targetConnectionId: connectionId,
            candidate: {
              candidate: init.candidate ?? '',
              sdpMid: init.sdpMid,
              sdpMLineIndex: init.sdpMLineIndex,
              usernameFragment: init.usernameFragment,
            },
          });
        }
      };

      // Handle connection state changes
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
          console.warn(`[VoiceChat] Connection ${pc.connectionState} with ${username}`);
        }
      };

      // Store peer connection
      peerConnectionsRef.current.set(connectionId, {
        connection: pc,
        remoteStream: null,
        connectionId,
        userId,
        username,
        pendingCandidates: [],
      });

      return pc;
    },
    [socket]
  );

  /**
   * Create offer and send to peer
   */
  const createAndSendOffer = useCallback(
    async (pc: RTCPeerConnection, targetConnectionId: string) => {
      if (!socket) return;

      makingOfferRef.current.add(targetConnectionId);
      try {
        const offer = await pc.createOffer();
        // Check if connection state changed during async operation
        if (pc.signalingState !== 'stable') {
          return;
        }
        await pc.setLocalDescription(offer);
        socket.emit(ClientEvents.VoiceOffer, {
          targetConnectionId,
          sdp: pc.localDescription?.sdp ?? '',
        });
      } catch (err) {
        console.error('[VoiceChat] Error creating offer:', err);
      } finally {
        makingOfferRef.current.delete(targetConnectionId);
      }
    },
    [socket]
  );

  /**
   * Apply any ICE candidates queued before remote description was set
   */
  const drainPendingCandidates = useCallback(async (connectionId: string) => {
    const peer = peerConnectionsRef.current.get(connectionId);
    if (!peer) return;

    const { connection, pendingCandidates } = peer;
    if (!connection.remoteDescription) return;

    while (pendingCandidates.length > 0) {
      const candidate = pendingCandidates.shift();
      if (candidate) {
        try {
          await connection.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (err) {
          // Ignore errors for already-closed connections
          if (connection.signalingState !== 'closed') {
            console.error('[VoiceChat] Error adding queued ICE candidate:', err);
          }
        }
      }
    }
  }, []);

  /**
   * Close and cleanup a peer connection
   */
  const closePeerConnection = useCallback((connectionId: string) => {
    const peer = peerConnectionsRef.current.get(connectionId);
    if (peer) {
      peer.connection.close();
      peerConnectionsRef.current.delete(connectionId);
    }

    const audioEl = audioElementsRef.current.get(connectionId);
    if (audioEl) {
      audioEl.srcObject = null;
      audioElementsRef.current.delete(connectionId);
    }
  }, []);

  /**
   * Cleanup all peer connections and local stream
   */
  const cleanupAll = useCallback(() => {
    // Close all peer connections
    peerConnectionsRef.current.forEach((_, connectionId) => {
      closePeerConnection(connectionId);
    });
    peerConnectionsRef.current.clear();

    // Stop local stream
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    }

    // Cleanup audio elements
    audioElementsRef.current.forEach((audioEl) => {
      audioEl.srcObject = null;
    });
    audioElementsRef.current.clear();

    setParticipants([]);
  }, [closePeerConnection]);

  /**
   * Join voice chat
   */
  const joinVoiceChat = useCallback(async () => {
    if (!socket || isJoined || isJoining) return;

    setIsJoining(true);
    setError(null);

    try {
      // Request microphone access
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });

      localStreamRef.current = stream;

      // Join the voice room. THERE ARE NO ACK CALLBACKS on a raw WebSocket —
      // the contract answers `voice:join` with a named `voice:participants`
      // event, so the roster arrives through a one-shot listener registered
      // BEFORE the emit rather than through a third argument.
      const handleRoster = (data: VoiceParticipantsPayload) => {
        socket.off(ServerEvents.VoiceParticipants, handleRoster);

        setIsJoined(true);
        connectionIdRef.current = socket.id ?? null;
        setParticipants(data.participants);
        setIsJoining(false);

        // Create peer connections to existing participants. Only the peer with
        // the lower connection id initiates, to avoid glare.
        data.participants.forEach((participant) => {
          if (participant.connectionId === socket.id) return;

          const pc = getOrCreatePeerConnection(
            participant.connectionId,
            participant.userId,
            participant.username,
          );

          if (socket.id && socket.id < participant.connectionId) {
            createAndSendOffer(pc, participant.connectionId);
          }
        });
      };

      socket.on(ServerEvents.VoiceParticipants, handleRoster);
      socket.emit(ClientEvents.VoiceJoin, { workspaceId });
    } catch (err) {
      console.error('[VoiceChat] Error accessing microphone:', err);
      setError(
        err instanceof Error
          ? err.message
          : 'Failed to access microphone. Please check permissions.'
      );
      setIsJoining(false);
    }
  }, [
    socket,
    workspaceId,
    isJoined,
    isJoining,
    getOrCreatePeerConnection,
    createAndSendOffer,
  ]);

  /**
   * Leave voice chat
   */
  const leaveVoiceChat = useCallback(() => {
    if (!socket || !isJoined) return;

    // Nothing to wait for: the local teardown is not conditional on a reply,
    // and the others learn about it from the hub's `voice:left` broadcast.
    socket.emit(ClientEvents.VoiceLeave, { workspaceId });
    cleanupAll();
    setIsJoined(false);
    setIsMuted(false);
  }, [socket, workspaceId, isJoined, cleanupAll]);

  /**
   * Toggle microphone mute
   */
  const toggleMute = useCallback(() => {
    if (!localStreamRef.current) return;

    const newMuted = !isMuted;
    localStreamRef.current.getAudioTracks().forEach((track) => {
      track.enabled = !newMuted;
    });
    setIsMuted(newMuted);

    // Notify server. Absolute, not a toggle: the source's `voice-mute-toggle`
    // carried the new state anyway, and a true toggle desynchronises the moment
    // one frame is dropped.
    if (socket) {
      socket.emit(ClientEvents.VoiceMute, { isMuted: newMuted });
    }
  }, [isMuted, socket]);

  /**
   * Toggle speaker (remote audio playback)
   */
  const toggleSpeaker = useCallback(() => {
    const newSpeakerOff = !isSpeakerOff;
    setIsSpeakerOff(newSpeakerOff);

    // Mute/unmute all remote audio elements
    audioElementsRef.current.forEach((audioEl) => {
      audioEl.muted = newSpeakerOff;
    });
  }, [isSpeakerOff]);

  /**
   * Socket event handlers
   */
  useEffect(() => {
    if (!socket) return;

    // Handle new user joining voice chat
    const handleUserJoined = (data: VoiceJoinedPayload) => {
      const participant = data.participant;

      setParticipants((prev) => {
        if (prev.some((p) => p.connectionId === participant.connectionId)) return prev;
        return [...prev, participant];
      });

      // When a new user joins, the peer with the lower connection id initiates
      if (socket.id && socket.id < participant.connectionId) {
        const pc = getOrCreatePeerConnection(
          participant.connectionId,
          participant.userId,
          participant.username,
        );
        createAndSendOffer(pc, participant.connectionId);
      }
    };

    // Handle user leaving voice chat
    const handleUserLeft = (data: VoiceLeftPayload) => {
      closePeerConnection(data.connectionId);
      setParticipants((prev) => prev.filter((p) => p.connectionId !== data.connectionId));
    };

    // Handle incoming WebRTC offer (polite peer pattern)
    const handleOffer = async (data: VoiceOfferBroadcastPayload) => {
      if (!isJoined) return;

      const pc = getOrCreatePeerConnection(data.fromConnectionId, data.fromUserId, data.fromUsername);

      // Polite peer pattern: handle collision
      // If we're making an offer to this peer AND our ID is higher, we should rollback (we're polite)
      // If our ID is lower, we ignore their offer (they're polite and should rollback)
      const isPolite = socket.id ? socket.id > data.fromConnectionId : false;
      const offerCollision = makingOfferRef.current.has(data.fromConnectionId) || 
        pc.signalingState !== 'stable';

      if (offerCollision && !isPolite) {
        // We're impolite and have a collision - ignore their offer
        console.log('[VoiceChat] Ignoring colliding offer (we are impolite)');
        return;
      }

      try {
        // If we have a collision and we're polite, rollback our offer
        if (offerCollision && isPolite) {
          console.log('[VoiceChat] Rolling back local offer (we are polite)');
          await pc.setLocalDescription({ type: 'rollback' });
        }

        // The contract relays the raw SDP string, not a session-description
        // object, so the type is put back on here.
        await pc.setRemoteDescription(
          new RTCSessionDescription({ type: 'offer', sdp: data.sdp }),
        );
        await drainPendingCandidates(data.fromConnectionId);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        socket.emit(ClientEvents.VoiceAnswer, {
          targetConnectionId: data.fromConnectionId,
          sdp: pc.localDescription?.sdp ?? '',
        });
      } catch (err) {
        console.error('[VoiceChat] Error handling offer:', err);
      }
    };

    // Handle incoming WebRTC answer
    const handleAnswer = async (data: VoiceAnswerBroadcastPayload) => {
      const peer = peerConnectionsRef.current.get(data.fromConnectionId);
      if (!peer) return;

      const pc = peer.connection;
      
      // Only set remote answer if we're in the right state
      if (pc.signalingState !== 'have-local-offer') {
        console.log(`[VoiceChat] Ignoring answer - not in have-local-offer state (current: ${pc.signalingState})`);
        return;
      }

      try {
        await pc.setRemoteDescription(
          new RTCSessionDescription({ type: 'answer', sdp: data.sdp }),
        );
        await drainPendingCandidates(data.fromConnectionId);
      } catch (err) {
        console.error('[VoiceChat] Error handling answer:', err);
      }
    };

    // Handle incoming ICE candidate
    const handleIceCandidate = async (data: VoiceIceBroadcastPayload) => {
      if (!data.candidate) return;

      const peer = peerConnectionsRef.current.get(data.fromConnectionId);
        if (peer) {
          // If remote description not set yet, queue the candidate
          if (!peer.connection.remoteDescription) {
            peer.pendingCandidates.push(data.candidate);
            return;
          }

          try {
            await peer.connection.addIceCandidate(new RTCIceCandidate(data.candidate));
          } catch (err) {
            // Ignore ICE candidate errors during rollback
            if (peer.connection.signalingState !== 'closed') {
              console.error('[VoiceChat] Error adding ICE candidate:', err);
            }
          }
        }
    };

    // Handle mute state changes
    const handleMuteChanged = (data: VoiceMuteBroadcastPayload) => {
      setParticipants((prev) =>
        prev.map((p) => (p.connectionId === data.connectionId ? { ...p, isMuted: data.isMuted } : p))
      );
    };

    // Register event handlers
    socket.on(ServerEvents.VoiceJoined, handleUserJoined);
    socket.on(ServerEvents.VoiceLeft, handleUserLeft);
    socket.on(ServerEvents.VoiceOffer, handleOffer);
    socket.on(ServerEvents.VoiceAnswer, handleAnswer);
    socket.on(ServerEvents.VoiceIce, handleIceCandidate);
    socket.on(ServerEvents.VoiceMute, handleMuteChanged);

    return () => {
      socket.off(ServerEvents.VoiceJoined, handleUserJoined);
      socket.off(ServerEvents.VoiceLeft, handleUserLeft);
      socket.off(ServerEvents.VoiceOffer, handleOffer);
      socket.off(ServerEvents.VoiceAnswer, handleAnswer);
      socket.off(ServerEvents.VoiceIce, handleIceCandidate);
      socket.off(ServerEvents.VoiceMute, handleMuteChanged);
    };
  }, [socket, isJoined, getOrCreatePeerConnection, createAndSendOffer, closePeerConnection]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      cleanupAll();
    };
  }, [cleanupAll]);

  return {
    isJoined,
    isJoining,
    isMuted,
    isSpeakerOff,
    participants,
    error,
    joinVoiceChat,
    leaveVoiceChat,
    toggleMute,
    toggleSpeaker,
  };
}
