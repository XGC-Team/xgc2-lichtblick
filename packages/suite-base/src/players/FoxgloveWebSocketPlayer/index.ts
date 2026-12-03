// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/
import {
  ChannelId,
  FoxgloveClient,
  ServerCapability,
  SubscriptionId,
  ServiceCallPayload,
  ServiceCallRequest,
  ServiceCallResponse,
  Parameter,
  StatusLevel,
  FetchAssetStatus,
  FetchAssetResponse,
  BinaryOpcode,
  IWebSocket,
} from "@foxglove/ws-protocol";
import * as base64 from "@protobufjs/base64";
import * as _ from "lodash-es";
import { v4 as uuidv4 } from "uuid";

import { debouncePromise } from "@lichtblick/den/async";
import Log from "@lichtblick/log";
import { parseChannel } from "@lichtblick/mcap-support";
import { MessageDefinition, isMsgDefEqual } from "@lichtblick/message-definition";
import CommonRosTypes from "@lichtblick/rosmsg-msgs-common";
import { MessageWriter as Ros1MessageWriter } from "@lichtblick/rosmsg-serialization";
import { MessageWriter as Ros2MessageWriter } from "@lichtblick/rosmsg2-serialization";
import {
  fromMillis,
  fromNanoSec,
  isGreaterThan,
  isLessThan,
  subtract,
  Time,
} from "@lichtblick/rostime";
import { ParameterValue } from "@lichtblick/suite";
import {
  noteLiveViewPaused,
  subscribeEmbeddedParkedState,
} from "@lichtblick/suite-base/components/EmbeddedParkedSignal";
import { Asset } from "@lichtblick/suite-base/components/PanelExtensionAdapter";
import PlayerAlertManager from "@lichtblick/suite-base/players/PlayerAlertManager";
import { PLAYER_CAPABILITIES } from "@lichtblick/suite-base/players/constants";
import { estimateObjectSize } from "@lichtblick/suite-base/players/messageMemoryEstimation";
import {
  AdvertiseOptions,
  MessageEvent,
  Player,
  PlayerMetricsCollectorInterface,
  PlayerPresence,
  PlayerAlert,
  PlayerState,
  PublishPayload,
  SubscribePayload,
  Topic,
  TopicStats,
} from "@lichtblick/suite-base/players/types";
import { HIGH_FREQUENCY_ALERT, LOG_SCHEMAS } from "@lichtblick/suite-base/players/utils/constants";
import { isTopicHighFrequency } from "@lichtblick/suite-base/players/utils/isTopicHighFrequency";
import { COMPRESSED_VIDEO_DATATYPES } from "@lichtblick/suite-base/util/foxgloveSchemas";
import rosDatatypesToMessageDefinition from "@lichtblick/suite-base/util/rosDatatypesToMessageDefinition";

import { JsonMessageWriter } from "./JsonMessageWriter";
import WorkerSocketAdapter from "./WorkerSocketAdapter";
import {
  CURRENT_FRAME_MAXIMUM_SIZE_BYTES,
  FALLBACK_PUBLICATION_ENCODING,
  GET_ALL_PARAMS_PERIOD_MS,
  GET_ALL_PARAMS_REQUEST_ID,
  ROS_ENCODINGS,
  SUBSCRIPTION_WARNING_SUPPRESSION_MS,
  SUPPORTED_PUBLICATION_ENCODINGS,
  SUPPORTED_SERVICE_ENCODINGS,
  ZERO_TIME,
} from "./constants";
import { dataTypeToFullName, statusLevelToAlertSeverity } from "./helpers";
import {
  inspectAnnexBVideoFrame,
  isTransformSchemaName,
  LiveMessageQueue,
  LiveMessageRetention,
} from "./liveMessageQueue";
import { reconnectDelay } from "./reconnect";
import {
  isDeferredSnapshotEvent,
  isSnapshotStateSchema,
  makeDeferredSnapshotEvent,
  resolveDeferredSnapshotEvent,
  snapshotCoalescingTopics,
  LiveQueueMessage,
} from "./snapshotFrameCoalescing";
import {
  MessageWriter,
  MessageDefinitionMap,
  Publication,
  ResolvedChannel,
  ResolvedService,
} from "./types";

const log = Log.getLogger(__dirname);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const SUBPROTOCOLS = [FoxgloveClient.SUPPORTED_SUBPROTOCOL, "foxglove.sdk.v1"];

export default class FoxgloveWebSocketPlayer implements Player {
  readonly #sourceId: string;

  #url: string; // WebSocket URL.
  #name: string;
  #client?: FoxgloveClient; // The client when we're connected.
  #socket?: IWebSocket;
  #operationSockets = new Map<FoxgloveClient, IWebSocket>();
  #id: string = uuidv4(); // Unique ID for this player session.
  #serverCapabilities: string[] = [];
  #playerCapabilities: (typeof PLAYER_CAPABILITIES)[keyof typeof PLAYER_CAPABILITIES][] = [];
  #supportedEncodings?: string[];
  #listener?: (arg0: PlayerState) => Promise<void>; // Listener for _emitState().
  #closed: boolean = false; // Whether the player has been completely closed using close().
  #topics?: Topic[]; // Topics as published by the WebSocket.
  #topicsStats = new Map<string, TopicStats>(); // Topic names to topic statistics.
  // Server message timestamps used only for the live frequency alert. Live
  // topic stats exposed to panels do not describe a fixed first/last boundary.
  #frequencyObservations = new Map<string, TopicStats>();
  // Set when #topicsStats was mutated in place since the last emitted state;
  // the next #emitState mints a fresh Map identity for consumers.
  #topicsStatsChanged = false;
  #datatypes: MessageDefinitionMap = new Map(); // Datatypes as published by the WebSocket.
  #parsedMessages = new LiveMessageQueue<LiveQueueMessage>(CURRENT_FRAME_MAXIMUM_SIZE_BYTES);
  #snapshotCoalescingTopics = new Set<string>();
  /** View demand is parked while the embed or document is hidden. */
  #parked = false;
  #embeddedParked = false;
  #unsubscribeParkedSignal?: () => void;
  #receivedBytes: number = 0;
  #metricsCollector: PlayerMetricsCollectorInterface;
  #presence: PlayerPresence = PlayerPresence.INITIALIZING;
  #alerts = new PlayerAlertManager();
  #numTimeSeeks = 0;
  #profile?: string;
  #urlState: PlayerState["urlState"];

  /** Earliest time seen */
  #startTime?: Time;
  /** Latest time seen */
  #endTime?: Time;
  /* The most recent published time, if available */
  #clockTime?: Time;
  /* Flag indicating if the server publishes time messages */
  #serverPublishesTime = false;

  #unresolvedSubscriptions = new Set<string>();
  #subscriptionTopics = new Set<string>();
  #subscriptionRevision = 0;
  #appliedSubscriptionRevision?: number;
  #resolvedSubscriptionsByTopic = new Map<string, SubscriptionId>();
  #resolvedSubscriptionsById = new Map<SubscriptionId, ResolvedChannel>();
  #channelsByTopic = new Map<string, ResolvedChannel>();
  #channelsById = new Map<ChannelId, ResolvedChannel>();
  #unsupportedChannelIds = new Set<ChannelId>();
  #recentlyCanceledSubscriptions = new Set<SubscriptionId>();
  #parameters = new Map<string, ParameterValue>();
  #getParameterInterval?: ReturnType<typeof setInterval>;
  #openTimeout?: ReturnType<typeof setTimeout>;
  #connectionAttemptTimeout?: ReturnType<typeof setTimeout>;
  #reconnectAttempt = 0;
  #connectionFailedShown = false;
  #lastReconnectLogAt?: number;
  #suppressedReconnectFailures = 0;
  #publishers: AdvertiseOptions[] = [];
  #publisherRevision = 0;
  #appliedPublisherRevision?: number;
  #publicationsByTopic = new Map<string, Publication>();
  #serviceCallEncoding?: string;
  #servicesByName = new Map<string, ResolvedService>();
  #serviceResponseCbs = new Map<
    ServiceCallRequest["callId"],
    {
      client: FoxgloveClient;
      response: (response: ServiceCallResponse) => void;
      reject: (error: Error) => void;
    }
  >();
  #publishedTopics?: Map<string, Set<string>>;
  #subscribedTopics?: Map<string, Set<string>>;
  #advertisedServices?: Map<string, Set<string>>;
  #nextServiceCallId = 0;
  #nextAssetRequestId = 0;
  #fetchAssetRequests = new Map<number, (response: FetchAssetResponse) => void>();
  #fetchedAssets = new Map<string, Promise<Asset>>();
  #parameterTypeByName = new Map<string, Parameter["type"]>();
  #messageSizeEstimateByTopic: Record<string, number> = {};
  #ishighFrequencyMessage = false;

  public constructor({
    url,
    metricsCollector,
    sourceId,
  }: {
    url: string;
    metricsCollector: PlayerMetricsCollectorInterface;
    sourceId: string;
  }) {
    this.#metricsCollector = metricsCollector;
    this.#url = url;
    this.#name = url;
    this.#metricsCollector.playerConstructed();
    this.#sourceId = sourceId;
    this.#urlState = {
      sourceId: this.#sourceId,
      parameters: { url: this.#url },
    };
    // Invoked immediately with the current state, so a player constructed
    // while the embed is already parked starts parked.
    this.#unsubscribeParkedSignal = subscribeEmbeddedParkedState((parked) => {
      this.#embeddedParked = parked;
      this.#updateParked();
    });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.#updateParked);
    }
    this.#updateParked();
    this.#open();
  }

  #open = (): void => {
    this.#openTimeout = undefined;
    if (this.#closed || this.#parked || this.#client != undefined) {
      return;
    }

    const subprotocols = SUBPROTOCOLS;

    let client: FoxgloveClient;
    try {
      const socket =
        typeof Worker !== "undefined"
          ? new WorkerSocketAdapter(this.#url, subprotocols)
          : (new WebSocket(this.#url, subprotocols) as IWebSocket);
      this.#socket = socket;
      client = new FoxgloveClient({ ws: socket });
    } catch {
      const socket = this.#socket;
      this.#socket = undefined;
      socket?.close();
      if (socket instanceof WorkerSocketAdapter) {
        socket.terminate();
      }
      this.#reconnect();
      return;
    }
    this.#client = client;
    // A hung handshake must also release the worker and allow another attempt.
    this.#connectionAttemptTimeout = setTimeout(() => {
      if (this.#client === client) {
        this.#reconnect();
      }
    }, 10000);

    this.#client.on("open", () => {
      if (this.#closed || this.#client !== client) {
        return;
      }
      if (this.#connectionAttemptTimeout != undefined) {
        clearTimeout(this.#connectionAttemptTimeout);
        this.#connectionAttemptTimeout = undefined;
      }
      this.#reconnectAttempt = 0;
      this.#presence = PlayerPresence.PRESENT;
      this.#resetSessionState();
      this.#alerts.clear();
      this.#connectionFailedShown = false;
      this.#channelsById.clear();
      this.#channelsByTopic.clear();
      this.#servicesByName.clear();
      this.#publicationsByTopic.clear();
      this.#appliedPublisherRevision = undefined;
      this.#appliedSubscriptionRevision = undefined;
      this.#unresolvedSubscriptions = new Set(this.#subscriptionTopics);
      this.#resolvedSubscriptionsById.clear();
      this.#resolvedSubscriptionsByTopic.clear();
      this.#serverCapabilities = [];
      this.#playerCapabilities = [];
      this.#supportedEncodings = undefined;

      // Re-assign members that are emitted as player state
      this.#profile = undefined;
      this.#publishedTopics = undefined;
      this.#subscribedTopics = undefined;
      this.#advertisedServices = undefined;
      this.#datatypes = new Map();
      this.#parameters = new Map();
      this.#ishighFrequencyMessage = false;
      this.#emitState();
    });

    this.#client.on("error", (err) => {
      if (this.#closed || this.#client !== client) {
        return;
      }

      if (
        (err as unknown as undefined | { message?: string })?.message != undefined &&
        err.message.includes("insecure WebSocket connection")
      ) {
        this.#alerts.addAlert("ws:connection-failed", {
          severity: "error",
          message: "Insecure WebSocket connection",
          tip: `Check that the WebSocket server at ${
            this.#url
          } is reachable and supports protocol version one of: ${subprotocols.join(", ")}.`,
        });
        this.#connectionFailedShown = false;
        this.#emitState();
      }
    });

    // Note: We've observed closed being called not only when an already open connection is closed
    // but also when a new connection fails to open
    //
    // Note: We explicitly avoid clearing state like start/end times, datatypes, etc to preserve
    // this during a disconnect event. Any necessary state clearing is handled once a new connection
    // is established
    this.#client.on("close", () => {
      if (this.#client === client) {
        this.#reconnect();
      } else if (this.#operationSockets.delete(client)) {
        this.#rejectPendingServiceCalls(client);
      }
    });

    this.#client.on("serverInfo", (event) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      if (!Array.isArray(event.capabilities)) {
        this.#alerts.addAlert("ws:invalid-capabilities", {
          severity: "warn",
          message: `Server sent an invalid or missing capabilities field: '${event.capabilities}'`,
        });
      }

      const newSessionId = event.sessionId ?? uuidv4();
      if (this.#id !== newSessionId) {
        this.#resetSessionState();
      }

      this.#id = newSessionId;
      this.#name = `${this.#url}\n${event.name}`;
      this.#serverCapabilities = Array.isArray(event.capabilities) ? event.capabilities : [];
      this.#serverPublishesTime = this.#serverCapabilities.includes(ServerCapability.time);
      this.#supportedEncodings = event.supportedEncodings;
      this.#datatypes = new Map();

      // If the server publishes the time we clear any existing clockTime we might have and let the
      // server override
      if (this.#serverPublishesTime) {
        this.#clockTime = undefined;
      }

      const maybeRosDistro = event.metadata?.["ROS_DISTRO"];
      if (maybeRosDistro) {
        const rosDistro = maybeRosDistro;
        const isRos1 = ["melodic", "noetic"].includes(rosDistro);
        this.#profile = isRos1 ? "ros1" : "ros2";

        // Add common ROS message definitions
        const rosDataTypes = isRos1
          ? CommonRosTypes.ros1
          : ["foxy", "galactic"].includes(rosDistro)
            ? CommonRosTypes.ros2galactic
            : CommonRosTypes.ros2humble;

        const dataTypes: MessageDefinitionMap = new Map();
        for (const dataType in rosDataTypes) {
          const msgDef = (rosDataTypes as Record<string, MessageDefinition>)[dataType]!;
          dataTypes.set(dataType, msgDef);
        }
        this.#updateDataTypes(dataTypes);
      }

      if (event.capabilities.includes(ServerCapability.clientPublish)) {
        this.#playerCapabilities = this.#playerCapabilities.concat(PLAYER_CAPABILITIES.advertise);
        this.#setupPublishers();
      }
      if (event.capabilities.includes(ServerCapability.services)) {
        this.#serviceCallEncoding = event.supportedEncodings?.find((e) =>
          SUPPORTED_SERVICE_ENCODINGS.includes(e),
        );

        const alertId = "callService:unsupportedEncoding";
        if (this.#serviceCallEncoding) {
          this.#playerCapabilities = this.#playerCapabilities.concat(
            PLAYER_CAPABILITIES.callServices,
          );
          this.#alerts.removeAlert(alertId);
        } else {
          this.#alerts.addAlert(alertId, {
            severity: "warn",
            message: `Calling services is disabled as no compatible encoding could be found. \
            The server supports [${event.supportedEncodings?.join(", ")}], \
            but Studio only supports [${SUPPORTED_SERVICE_ENCODINGS.join(", ")}]`,
          });
        }
      }

      if (event.capabilities.includes(ServerCapability.parameters)) {
        this.#playerCapabilities = this.#playerCapabilities.concat(
          PLAYER_CAPABILITIES.getParameters,
          PLAYER_CAPABILITIES.setParameters,
        );

        this.#startParameterObservation();
      }

      if (event.capabilities.includes(ServerCapability.connectionGraph)) {
        client.subscribeConnectionGraph();
      }

      if (event.capabilities.includes(ServerCapability.assets)) {
        this.#playerCapabilities = this.#playerCapabilities.concat(PLAYER_CAPABILITIES.assets);
      }

      this.#emitState();
    });

    this.#client.on("status", (event) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      const msg = `FoxgloveWebSocket: ${event.message}`;
      if (event.level === StatusLevel.INFO) {
        log.info(msg);
      } else if (event.level === StatusLevel.WARNING) {
        log.warn(msg);
      } else {
        log.error(msg);
      }

      const alert: PlayerAlert = {
        message: event.message,
        severity: statusLevelToAlertSeverity(event.level),
      };

      if (event.message === "Send buffer limit reached") {
        alert.tip =
          "Server is dropping messages to the client. Check if you are subscribing to large or frequent topics or adjust your server send buffer limit.";
      }

      this.#alerts.addAlert(event.message, alert);
      this.#emitState();
    });

    this.#client.on("advertise", (newChannels) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      for (const channel of newChannels) {
        let parsedChannel;
        try {
          let schemaEncoding;
          let schemaData;
          if (
            channel.encoding === "json" &&
            (channel.schemaEncoding == undefined || channel.schemaEncoding === "jsonschema")
          ) {
            schemaEncoding = "jsonschema";
            schemaData = textEncoder.encode(channel.schema);
          } else if (
            channel.encoding === "protobuf" &&
            (channel.schemaEncoding == undefined || channel.schemaEncoding === "protobuf")
          ) {
            schemaEncoding = "protobuf";
            schemaData = new Uint8Array(base64.length(channel.schema));
            if (base64.decode(channel.schema, schemaData, 0) !== schemaData.byteLength) {
              throw new Error(`Failed to decode base64 schema on channel ${channel.id}`);
            }
          } else if (
            channel.encoding === "flatbuffer" &&
            (channel.schemaEncoding == undefined || channel.schemaEncoding === "flatbuffer")
          ) {
            schemaEncoding = "flatbuffer";
            schemaData = new Uint8Array(base64.length(channel.schema));
            if (base64.decode(channel.schema, schemaData, 0) !== schemaData.byteLength) {
              throw new Error(`Failed to decode base64 schema on channel ${channel.id}`);
            }
          } else if (
            channel.encoding === "ros1" &&
            (channel.schemaEncoding == undefined || channel.schemaEncoding === "ros1msg")
          ) {
            schemaEncoding = "ros1msg";
            schemaData = textEncoder.encode(channel.schema);
          } else if (
            channel.encoding === "cdr" &&
            (channel.schemaEncoding == undefined ||
              ["ros2idl", "ros2msg", "omgidl"].includes(channel.schemaEncoding))
          ) {
            schemaEncoding = channel.schemaEncoding ?? "ros2msg";
            schemaData = textEncoder.encode(channel.schema);
          } else {
            const msg = channel.schemaEncoding
              ? `Unsupported combination of message / schema encoding: (${channel.encoding} / ${channel.schemaEncoding})`
              : `Unsupported message encoding ${channel.encoding}`;
            throw new Error(msg);
          }
          parsedChannel = parseChannel({
            messageEncoding: channel.encoding,
            schema: { name: channel.schemaName, encoding: schemaEncoding, data: schemaData },
          });
        } catch (error) {
          this.#unsupportedChannelIds.add(channel.id);
          this.#alerts.addAlert(`schema:${channel.topic}`, {
            severity: "error",
            message: `Failed to parse channel schema on ${channel.topic}`,
            error,
          });
          this.#emitState();
          continue;
        }
        const existingChannel = this.#channelsByTopic.get(channel.topic);
        if (existingChannel && !_.isEqual(channel, existingChannel.channel)) {
          this.#alerts.addAlert(`duplicate-topic:${channel.topic}`, {
            severity: "error",
            message: `Multiple channels advertise the same topic: ${channel.topic} (${existingChannel.channel.id} and ${channel.id})`,
          });
          this.#emitState();
          continue;
        }
        const resolvedChannel = { channel, parsedChannel };
        this.#channelsById.set(channel.id, resolvedChannel);
        this.#channelsByTopic.set(channel.topic, resolvedChannel);
      }
      this.#updateTopicsAndDatatypes();
      this.#emitState();
      this.#processUnresolvedSubscriptions();
    });

    this.#client.on("unadvertise", (removedChannels) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      for (const id of removedChannels) {
        const chanInfo = this.#channelsById.get(id);
        if (!chanInfo) {
          if (!this.#unsupportedChannelIds.delete(id)) {
            this.#alerts.addAlert(`unadvertise:${id}`, {
              severity: "error",
              message: `Server unadvertised channel ${id} that was not advertised`,
            });
            this.#emitState();
          }
          continue;
        }
        for (const [subId, { channel }] of this.#resolvedSubscriptionsById) {
          if (channel.id === id) {
            this.#resolvedSubscriptionsById.delete(subId);
            this.#resolvedSubscriptionsByTopic.delete(channel.topic);
            client.unsubscribe(subId);
            this.#unresolvedSubscriptions.add(channel.topic);
          }
        }
        this.#channelsById.delete(id);
        this.#channelsByTopic.delete(chanInfo.channel.topic);
      }
      this.#updateTopicsAndDatatypes();
      this.#emitState();
    });

    this.#client.on("message", ({ subscriptionId, data, timestamp }) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      const chanInfo = this.#resolvedSubscriptionsById.get(subscriptionId);
      if (!chanInfo) {
        const wasRecentlyCanceled = this.#recentlyCanceledSubscriptions.has(subscriptionId);
        if (!wasRecentlyCanceled) {
          this.#alerts.addAlert(`message-missing-subscription:${subscriptionId}`, {
            severity: "warn",
            message: `Received message on unknown subscription id: ${subscriptionId}. This might be a WebSocket server bug.`,
          });
          this.#emitState();
        }
        return;
      }

      try {
        this.#receivedBytes += data.byteLength;
        const receiveTime = this.#getCurrentTime();
        const topic = chanInfo.channel.topic;

        // Snapshot-semantics topics: defer deserialization to drain time and
        // keep only the latest when every subscriber permits sampling. A stalled
        // or hidden pipeline then parses and applies one message per topic
        // instead of every queued one. See snapshotFrameCoalescing.ts for the
        // schema safety rules.
        if (
          this.#snapshotCoalescingTopics.has(topic) &&
          isSnapshotStateSchema(chanInfo.channel.schemaName)
        ) {
          this.#parsedMessages.enqueue(
            {
              value: makeDeferredSnapshotEvent({
                topic,
                schemaName: chanInfo.channel.schemaName,
                receiveTime,
                data,
                deserialize: chanInfo.parsedChannel.deserialize,
              }),
              sizeInBytes: data.byteLength,
              key: topic,
              retention: "replaceable",
            },
            { supersedeReplaceable: true },
          );
          this.#bumpTopicStats(topic);
          this.#emitState();
          return;
        }

        const deserializedMessage = chanInfo.parsedChannel.deserialize(data);

        // Lookup the size estimate for this topic or compute it if not found in the cache.
        let msgSizeEstimate = this.#messageSizeEstimateByTopic[topic];
        if (msgSizeEstimate == undefined) {
          msgSizeEstimate = estimateObjectSize(deserializedMessage);
          this.#messageSizeEstimateByTopic[topic] = msgSizeEstimate;
        }

        const sizeInBytes = Math.max(data.byteLength, msgSizeEstimate);
        const parsedMessage: MessageEvent = {
          topic,
          receiveTime,
          message: deserializedMessage,
          sizeInBytes,
          schemaName: chanInfo.channel.schemaName,
        };
        const isVideo = COMPRESSED_VIDEO_DATATYPES.has(parsedMessage.schemaName);
        const videoData = isVideo ? (deserializedMessage as { data?: unknown }).data : undefined;
        const retention: LiveMessageRetention = isVideo
          ? "video"
          : topic === "/tf" ||
              topic === "/tf_static" ||
              isTransformSchemaName(parsedMessage.schemaName)
            ? "protected"
            : "replaceable";
        const enqueueResult = this.#parsedMessages.enqueue({
          value: parsedMessage,
          sizeInBytes,
          key: topic,
          retention,
          protectedPriority: topic === "/tf_static" ? "high" : "normal",
          isVideoRecoveryPoint:
            isVideo && videoData instanceof Uint8Array
              ? inspectAnnexBVideoFrame(videoData).isRecoveryPoint
              : undefined,
        });
        if (enqueueResult.droppedEntries > 0 || enqueueResult.sizeLimitExceeded) {
          this.#alerts.addAlert(`webSocketPlayer:parsedMessageCacheFull`, {
            severity: "error",
            message: `WebSocketPlayer maximum frame size (${(
              CURRENT_FRAME_MAXIMUM_SIZE_BYTES / 1_000_000
            ).toFixed(
              2,
            )}MB) reached. Dropping stale telemetry or complete video GOPs; sustained pressure may also drop the oldest transforms. Individually oversized messages are rejected. This accumulation can occur if the browser tab has been inactive.`,
          });
        }

        this.#bumpTopicStats(topic);

        if (
          !this.#ishighFrequencyMessage &&
          chanInfo.channel.schemaName &&
          !LOG_SCHEMAS.has(chanInfo.channel.schemaName)
        ) {
          const observedTime = fromNanoSec(timestamp);
          let observation = this.#frequencyObservations.get(topic);
          if (
            !observation ||
            (observation.lastMessageTime != undefined &&
              isLessThan(observedTime, observation.lastMessageTime))
          ) {
            // A rewind begins a fresh observation; the public message count
            // remains cumulative for this live session.
            observation = { numMessages: 0, firstMessageTime: observedTime };
            this.#frequencyObservations.set(topic, observation);
          }
          observation.numMessages++;
          observation.lastMessageTime = observedTime;
          const duration = subtract(observedTime, observation.firstMessageTime!);
          this.#ishighFrequencyMessage = isTopicHighFrequency({
            topicStats: this.#frequencyObservations,
            topic: { name: topic, schemaName: chanInfo.channel.schemaName },
            duration,
          });
          if (this.#ishighFrequencyMessage) {
            this.#frequencyObservations.clear();
            this.#alerts.addAlert(HIGH_FREQUENCY_ALERT.id, {
              severity: HIGH_FREQUENCY_ALERT.severity,
              message: HIGH_FREQUENCY_ALERT.message,
              error: new Error(HIGH_FREQUENCY_ALERT.errorMessage),
            });
          }
        }
      } catch (error) {
        this.#alerts.addAlert(`message:${chanInfo.channel.topic}`, {
          severity: "error",
          message: `Failed to parse message on ${chanInfo.channel.topic}`,
          error,
        });
      }
      this.#emitState();
    });

    this.#client.on("time", ({ timestamp }) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      if (!this.#serverPublishesTime) {
        return;
      }

      const time = fromNanoSec(timestamp);
      if (this.#clockTime != undefined && isLessThan(time, this.#clockTime)) {
        this.#numTimeSeeks++;
        this.#parsedMessages.clear();
      }

      // Override any previous start/end time when we set a clockTime for the first time which means
      // we've received the first "time" event and know the server controlled time.
      if (!this.#clockTime) {
        this.#startTime = time;
        this.#endTime = time;
      }

      this.#clockTime = time;
      this.#emitState();
    });

    this.#client.on("parameterValues", ({ parameters, id }) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      const mappedParameters = parameters.map((param) => {
        return param.type === "byte_array"
          ? {
              ...param,
              value: Uint8Array.from(atob(param.value as string), (c) => c.charCodeAt(0)),
            }
          : param;
      });
      const parameterTypes = parameters.map((p) => [p.name, p.type] as [string, Parameter["type"]]);
      const parameterTypesMap = new Map<string, Parameter["type"]>(parameterTypes);

      const newParameters = mappedParameters.filter((param) => !this.#parameters.has(param.name));

      if (id === GET_ALL_PARAMS_REQUEST_ID) {
        // Reset params
        this.#parameters = new Map(mappedParameters.map((param) => [param.name, param.value]));
        this.#parameterTypeByName = parameterTypesMap;
      } else {
        // Update params
        const updatedParameters = new Map(this.#parameters);
        mappedParameters.forEach((param) => updatedParameters.set(param.name, param.value));
        this.#parameters = updatedParameters;
        for (const [paramName, paramType] of parameterTypesMap) {
          this.#parameterTypeByName.set(paramName, paramType);
        }
      }

      this.#emitState();

      if (
        newParameters.length > 0 &&
        this.#serverCapabilities.includes(ServerCapability.parametersSubscribe)
      ) {
        // Subscribe to value updates of new parameters
        client.subscribeParameterUpdates(newParameters.map((p) => p.name));
      }
    });

    this.#client.on("advertiseServices", (services) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      if (!this.#serviceCallEncoding) {
        return;
      }

      let defaultSchemaEncoding = "";
      if (this.#serviceCallEncoding === "json") {
        defaultSchemaEncoding = "jsonschema";
      } else if (this.#serviceCallEncoding === "ros1") {
        defaultSchemaEncoding = "ros1msg";
      } else if (this.#serviceCallEncoding === "cdr") {
        defaultSchemaEncoding = "ros2msg";
      }

      for (const service of services) {
        const serviceAlertId = `service:${service.id}`;
        // If not explicitly given, derive request / response type name from the service type
        // (according to ROS convention).
        const requestType = service.request?.schemaName ?? `${service.type}_Request`;
        const responseType = service.response?.schemaName ?? `${service.type}_Response`;
        const requestMsgEncoding = service.request?.encoding ?? this.#serviceCallEncoding;
        const responseMsgEncoding = service.response?.encoding ?? this.#serviceCallEncoding;

        // Note: The `requestSchema` and `responseSchema` fields are deprecated in @foxglove/ws-protocol.
        // However, they are still required for compatibility with Foxglove Bridge.
        // We are temporarily reintroducing support for these fields to avoid blocking users.
        // This usage should be removed once Foxglove Bridge transitions away from these deprecated fields.
        try {
          if (
            // eslint-disable-next-line @typescript-eslint/no-deprecated
            (service.request == undefined && service.requestSchema == undefined) ||
            // eslint-disable-next-line @typescript-eslint/no-deprecated
            (service.response == undefined && service.responseSchema == undefined)
          ) {
            throw new Error("Invalid service definition, at least one required field is missing");
          } else if (
            !defaultSchemaEncoding &&
            (service.request == undefined || service.response == undefined)
          ) {
            throw new Error("Cannot determine service request or response schema encoding");
          } else if (!SUPPORTED_SERVICE_ENCODINGS.includes(requestMsgEncoding)) {
            const supportedEncodingsStr = SUPPORTED_SERVICE_ENCODINGS.join(", ");
            throw new Error(
              `Unsupported service request message encoding. ${requestMsgEncoding} not in list of supported encodings [${supportedEncodingsStr}]`,
            );
          }

          const parseChannelOptions = { allowEmptySchema: true };
          const parsedRequest = parseChannel(
            {
              messageEncoding: requestMsgEncoding,
              schema: {
                name: requestType,
                encoding: service.request?.schemaEncoding ?? defaultSchemaEncoding,
                // eslint-disable-next-line @typescript-eslint/no-deprecated
                data: textEncoder.encode(service.request?.schema ?? service.requestSchema),
              },
            },
            parseChannelOptions,
          );
          const parsedResponse = parseChannel(
            {
              messageEncoding: responseMsgEncoding,
              schema: {
                name: responseType,
                encoding: service.response?.schemaEncoding ?? defaultSchemaEncoding,
                // eslint-disable-next-line @typescript-eslint/no-deprecated
                data: textEncoder.encode(service.response?.schema ?? service.responseSchema),
              },
            },
            parseChannelOptions,
          );
          const requestMsgDef = rosDatatypesToMessageDefinition(
            parsedRequest.datatypes,
            requestType,
          );
          let requestMessageWriter: MessageWriter | undefined;
          if (requestMsgEncoding === "ros1") {
            requestMessageWriter = new Ros1MessageWriter(requestMsgDef);
          } else if (requestMsgEncoding === "cdr") {
            requestMessageWriter = new Ros2MessageWriter(requestMsgDef);
          } else if (requestMsgEncoding === "json") {
            requestMessageWriter = new JsonMessageWriter();
          }
          if (!requestMessageWriter) {
            // Should never go here as we sanity-checked the encoding already above
            throw new Error(`Unsupported service request message encoding ${requestMsgEncoding}`);
          }

          // Add type definitions for service response and request
          this.#updateDataTypes(parsedRequest.datatypes);
          this.#updateDataTypes(parsedResponse.datatypes);

          const resolvedService: ResolvedService = {
            service,
            parsedResponse,
            requestMessageWriter,
          };
          this.#servicesByName.set(service.name, resolvedService);
          this.#alerts.removeAlert(serviceAlertId);

          // Issue a warning to users if the service relies on deprecated fields (`requestSchema` or `responseSchema`).
          // This highlights the need for migration, as these fields will be removed in future versions.

          // eslint-disable-next-line @typescript-eslint/no-deprecated
          if (service.requestSchema || service.responseSchema) {
            this.#alerts.addAlert(serviceAlertId, {
              severity: "warn",
              message: `Service ${service.name}`,
              error: new Error(
                "requestSchema and responseSchema are deprecated and will not be supported in future versions of Lichtblick",
              ),
            });
          }
        } catch (error) {
          this.#alerts.addAlert(serviceAlertId, {
            severity: "error",
            message: `Failed to parse service ${service.name}`,
            error,
          });
        }
      }
      this.#emitState();
    });

    this.#client.on("unadvertiseServices", (serviceIds) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      let needsStateUpdate = false;
      for (const serviceId of serviceIds) {
        const service: ResolvedService | undefined = Object.values(this.#servicesByName).find(
          (srv) => srv.service.id === serviceId,
        );
        if (service) {
          this.#servicesByName.delete(service.service.name);
        }
        const serviceAlertId = `service:${serviceId}`;
        needsStateUpdate = this.#alerts.removeAlert(serviceAlertId) || needsStateUpdate;
      }
      if (needsStateUpdate) {
        this.#emitState();
      }
    });

    this.#client.on("serviceCallResponse", (response) => {
      const responseCallback = this.#serviceResponseCbs.get(response.callId);
      if (responseCallback?.client !== client) {
        if (this.#client !== client || this.#parked) {
          return;
        }
        this.#alerts.addAlert(`callService:${response.callId}`, {
          severity: "error",
          message: `Received a response for a service for which no callback was registered`,
        });
        return;
      }
      this.#serviceResponseCbs.delete(response.callId);
      responseCallback.response(response);
      this.#finishServiceCalls(client);
    });

    this.#client.on("serviceCallFailure", (failure) => {
      const pending = this.#serviceResponseCbs.get(failure.callId);
      if (pending?.client !== client) {
        return;
      }
      this.#serviceResponseCbs.delete(failure.callId);
      pending.reject(new Error(failure.message));
      this.#finishServiceCalls(client);
    });

    this.#client.on("connectionGraphUpdate", (event) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      if (event.publishedTopics.length > 0 || event.removedTopics.length > 0) {
        const newMap = new Map<string, Set<string>>(this.#publishedTopics ?? new Map());
        for (const { name, publisherIds } of event.publishedTopics) {
          newMap.set(name, new Set(publisherIds));
        }
        event.removedTopics.forEach((topic) => newMap.delete(topic));
        this.#publishedTopics = newMap;
      }
      if (event.subscribedTopics.length > 0 || event.removedTopics.length > 0) {
        const newMap = new Map<string, Set<string>>(this.#subscribedTopics ?? new Map());
        for (const { name, subscriberIds } of event.subscribedTopics) {
          newMap.set(name, new Set(subscriberIds));
        }
        event.removedTopics.forEach((topic) => newMap.delete(topic));
        this.#subscribedTopics = newMap;
      }
      if (event.advertisedServices.length > 0 || event.removedServices.length > 0) {
        const newMap = new Map<string, Set<string>>(this.#advertisedServices ?? new Map());
        for (const { name, providerIds } of event.advertisedServices) {
          newMap.set(name, new Set(providerIds));
        }
        event.removedServices.forEach((service) => newMap.delete(service));
        this.#advertisedServices = newMap;
      }

      this.#emitState();
    });

    this.#client.on("fetchAssetResponse", (response) => {
      if (this.#client !== client || this.#parked) {
        return;
      }
      const responseCallback = this.#fetchAssetRequests.get(response.requestId);
      if (!responseCallback) {
        throw Error(
          `Received a response for a fetch asset request for which no callback was registered`,
        );
      }
      responseCallback(response);
      this.#fetchAssetRequests.delete(response.requestId);
    });
  };

  #updateTopicsAndDatatypes() {
    // Build a new topics array from this._channelsById
    const topics: Topic[] = Array.from(this.#channelsById.values(), (chanInfo) => ({
      name: chanInfo.channel.topic,
      schemaName: chanInfo.channel.schemaName,
    }));

    // Remove stats entries for removed topics
    const topicsSet = new Set<string>(topics.map((topic) => topic.name));
    const topicStats = new Map(this.#topicsStats);
    for (const topic of topicStats.keys()) {
      if (!topicsSet.has(topic)) {
        topicStats.delete(topic);
        this.#frequencyObservations.delete(topic);
      }
    }

    this.#topicsStats = topicStats;
    this.#topics = topics;

    // Update the _datatypes map;
    for (const { parsedChannel } of this.#channelsById.values()) {
      this.#updateDataTypes(parsedChannel.datatypes);
    }

    this.#emitState();
  }

  #reconnect(): void {
    if (this.#closed || this.#openTimeout != undefined) {
      return;
    }
    const client = this.#client;
    this.#client = undefined;
    this.#socket = undefined;
    client?.close();
    if (this.#connectionAttemptTimeout != undefined) {
      clearTimeout(this.#connectionAttemptTimeout);
      this.#connectionAttemptTimeout = undefined;
    }
    if (this.#getParameterInterval != undefined) {
      clearInterval(this.#getParameterInterval);
      this.#getParameterInterval = undefined;
    }
    // Retain only the latest desired subscriptions, never disconnected message history.
    this.#unresolvedSubscriptions = new Set(this.#subscriptionTopics);
    this.#resolvedSubscriptionsById.clear();
    this.#resolvedSubscriptionsByTopic.clear();
    this.#parsedMessages.clear();
    if (client) {
      this.#rejectPendingServiceCalls(client);
    }
    if (this.#parked) {
      return;
    }
    this.#presence = PlayerPresence.RECONNECTING;
    // The alert stays up for the whole outage. Adding it logs, so it is added once per outage.
    if (!this.#connectionFailedShown) {
      this.#alerts.addAlert("ws:connection-failed", {
        severity: "error",
        message: "Connection failed",
        tip: `Check that the WebSocket server at ${
          this.#url
        } is reachable and supports protocol version one of: ${SUBPROTOCOLS.join(", ")}.`,
      });
      this.#connectionFailedShown = true;
    }
    const now = Date.now();
    if (this.#lastReconnectLogAt == undefined || now - this.#lastReconnectLogAt >= 10_000) {
      log.warn(
        `WebSocket ${this.#url} disconnected; retrying (${this.#suppressedReconnectFailures} suppressed failures)`,
      );
      this.#lastReconnectLogAt = now;
      this.#suppressedReconnectFailures = 0;
    } else {
      this.#suppressedReconnectFailures++;
    }
    this.#emitState();
    this.#openTimeout = setTimeout(
      this.#open,
      reconnectDelay(this.#reconnectAttempt++, Math.random()),
    );
  }

  // Update the message count for this topic. Count in place: #emitState
  // is debounced, so cloning the Map per message would almost always be
  // discarded. A fresh Map identity is minted only when state is emitted.
  #bumpTopicStats(topic: string): void {
    let stats = this.#topicsStats.get(topic);
    if (!stats) {
      stats = { numMessages: 0 };
      this.#topicsStats.set(topic, stats);
    }
    stats.numMessages++;
    this.#topicsStatsChanged = true;
  }

  // Potentially performance-sensitive; await can be expensive
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  #emitState = debouncePromise(() => {
    if (!this.#listener || this.#closed || this.#parked) {
      return Promise.resolve();
    }

    if (!this.#topics) {
      return this.#listener({
        name: this.#name,
        presence: this.#presence,
        progress: {},
        capabilities: this.#playerCapabilities,
        profile: undefined,
        playerId: this.#id,
        activeData: undefined,
        alerts: this.#alerts.alerts(),
        urlState: this.#urlState,
      });
    }

    const currentTime = this.#getCurrentTime();
    if (!this.#startTime || isLessThan(currentTime, this.#startTime)) {
      this.#startTime = currentTime;
    }
    if (!this.#endTime || isGreaterThan(currentTime, this.#endTime)) {
      this.#endTime = currentTime;
    }

    // Message handlers mutate #topicsStats in place; give consumers a new Map
    // identity only when counts actually changed since the previous emit.
    if (this.#topicsStatsChanged) {
      this.#topicsStats = new Map(this.#topicsStats);
      this.#topicsStatsChanged = false;
    }

    const { values: drained, remaining } = this.#parsedMessages.drainBounded(512, 16 * 1024 * 1024);
    const messages: MessageEvent[] = [];
    for (const entry of drained) {
      if (!isDeferredSnapshotEvent(entry)) {
        messages.push(entry);
        continue;
      }
      try {
        messages.push(resolveDeferredSnapshotEvent(entry));
      } catch (error) {
        this.#alerts.addAlert(`message:${entry.topic}`, {
          severity: "error",
          message: `Failed to parse message on ${entry.topic}`,
          error,
        });
      }
    }
    const emitResult = this.#listener({
      name: this.#name,
      presence: this.#presence,
      progress: {},
      capabilities: this.#playerCapabilities,
      profile: this.#profile,
      playerId: this.#id,
      alerts: this.#alerts.alerts(),
      urlState: this.#urlState,

      activeData: {
        messages,
        totalBytesReceived: this.#receivedBytes,
        startTime: this.#startTime,
        endTime: this.#endTime,
        currentTime,
        isPlaying: true,
        speed: 1,
        lastSeekTime: this.#numTimeSeeks,
        topics: this.#topics,
        topicStats: this.#topicsStats,
        datatypes: this.#datatypes,
        parameters: this.#parameters,
        publishedTopics: this.#publishedTopics,
        subscribedTopics: this.#subscribedTopics,
        services: this.#advertisedServices,
      },
    });
    if (remaining > 0) {
      void emitResult.finally(() => {
        if (!this.#closed && !this.#parked && this.#parsedMessages.getCount() > 0) {
          this.#emitState();
        }
      });
    }
    return emitResult;
  });

  public setListener(listener: (arg0: PlayerState) => Promise<void>): void {
    this.#listener = listener;
    this.#emitState();
  }

  public close(): void {
    this.#closed = true;
    this.#unsubscribeParkedSignal?.();
    this.#unsubscribeParkedSignal = undefined;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.#updateParked);
    }
    this.#client?.close();
    this.#client = undefined;
    this.#socket = undefined;
    this.#rejectPendingServiceCalls();
    for (const [client, socket] of this.#operationSockets) {
      client.close();
      if (socket instanceof WorkerSocketAdapter) {
        socket.terminate();
      }
    }
    this.#operationSockets.clear();
    if (this.#connectionAttemptTimeout != undefined) {
      clearTimeout(this.#connectionAttemptTimeout);
      this.#connectionAttemptTimeout = undefined;
    }
    if (this.#openTimeout != undefined) {
      clearTimeout(this.#openTimeout);
      this.#openTimeout = undefined;
    }
    if (this.#getParameterInterval != undefined) {
      clearInterval(this.#getParameterInterval);
      this.#getParameterInterval = undefined;
    }
  }

  public setSubscriptions(subscriptions: SubscribePayload[]): void {
    const prevSnapshotTopics = this.#snapshotCoalescingTopics;
    const nextSnapshotTopics = snapshotCoalescingTopics(subscriptions);
    this.#snapshotCoalescingTopics = nextSnapshotTopics;
    let snapshotPolicyChanged = prevSnapshotTopics.size !== nextSnapshotTopics.size;
    if (!snapshotPolicyChanged) {
      for (const topic of nextSnapshotTopics) {
        if (!prevSnapshotTopics.has(topic)) {
          snapshotPolicyChanged = true;
          break;
        }
      }
    }
    if (snapshotPolicyChanged) {
      // Flush any pending deferred snapshots when a lossless consumer joins/leaves
      // an already-subscribed topic so policy transitions take effect immediately.
      if (this.#parsedMessages.getCount() > 0 && !this.#closed && !this.#parked) {
        this.#emitState();
      }
    }
    const newTopics = new Set(subscriptions.map(({ topic }) => topic));
    if (
      newTopics.size !== this.#subscriptionTopics.size ||
      [...newTopics].some((topic) => !this.#subscriptionTopics.has(topic))
    ) {
      this.#subscriptionTopics = newTopics;
      this.#subscriptionRevision++;
    }

    if (!this.#client || this.#closed || this.#presence !== PlayerPresence.PRESENT) {
      // Remember requested subscriptions so we can retry subscribing when
      // the client is available.
      this.#unresolvedSubscriptions = newTopics;
      return;
    }
    if (this.#appliedSubscriptionRevision === this.#subscriptionRevision) {
      return;
    }

    for (const topic of newTopics) {
      if (!this.#resolvedSubscriptionsByTopic.has(topic)) {
        this.#unresolvedSubscriptions.add(topic);
      }
    }

    const topicStats = new Map(this.#topicsStats);
    for (const [topic, subId] of this.#resolvedSubscriptionsByTopic) {
      if (!newTopics.has(topic)) {
        this.#client.unsubscribe(subId);
        this.#resolvedSubscriptionsByTopic.delete(topic);
        this.#resolvedSubscriptionsById.delete(subId);
        this.#recentlyCanceledSubscriptions.add(subId);

        // Reset the message count for this topic
        topicStats.delete(topic);
        this.#frequencyObservations.delete(topic);

        setTimeout(
          () => this.#recentlyCanceledSubscriptions.delete(subId),
          SUBSCRIPTION_WARNING_SUPPRESSION_MS,
        );
      }
    }
    this.#topicsStats = topicStats;

    for (const topic of this.#unresolvedSubscriptions) {
      if (!newTopics.has(topic)) {
        this.#unresolvedSubscriptions.delete(topic);
      }
    }

    this.#processUnresolvedSubscriptions();
  }

  #processUnresolvedSubscriptions() {
    if (!this.#client || this.#parked || this.#presence !== PlayerPresence.PRESENT) {
      return;
    }

    for (const topic of this.#unresolvedSubscriptions) {
      const chanInfo = this.#channelsByTopic.get(topic);
      if (chanInfo) {
        const subId = this.#client.subscribe(chanInfo.channel.id);
        this.#unresolvedSubscriptions.delete(topic);
        this.#resolvedSubscriptionsByTopic.set(topic, subId);
        this.#resolvedSubscriptionsById.set(subId, chanInfo);
      }
    }
    if (this.#unresolvedSubscriptions.size === 0) {
      this.#appliedSubscriptionRevision = this.#subscriptionRevision;
    }
  }

  #updateParked = (): void => {
    this.#setParked(
      this.#embeddedParked ||
        (typeof document !== "undefined" && document.visibilityState === "hidden"),
    );
  };

  // eslint-disable-next-line @lichtblick/no-boolean-parameters
  #setParked(parked: boolean): void {
    if (this.#closed || parked === this.#parked) {
      return;
    }
    this.#parked = parked;
    if (parked) {
      noteLiveViewPaused();
      this.#parsedMessages.clear();
      this.#pauseViewSubscriptions();
      if (this.#getParameterInterval != undefined) {
        clearInterval(this.#getParameterInterval);
        this.#getParameterInterval = undefined;
      }
      if (
        this.#presence === PlayerPresence.PRESENT &&
        this.#serverCapabilities.includes(ServerCapability.connectionGraph)
      ) {
        this.#client?.unsubscribeConnectionGraph();
      }
      this.#cancelPendingAssets();
      if (!this.#client || !this.#hasPendingServiceCalls(this.#client)) {
        this.#closeParkedSocket();
      }
      return;
    }
    if (this.#client && this.#socket) {
      // A service response owns the old socket; a new view needs a fresh
      // channel advertisement instead of the stale pre-park inventory.
      this.#operationSockets.set(this.#client, this.#socket);
      this.#client = undefined;
      this.#socket = undefined;
    }
    this.#presence = PlayerPresence.RECONNECTING;
    this.#open();
  }

  /** Release every view subscription, including transform and snapshot topics. */
  #pauseViewSubscriptions(): void {
    if (!this.#client) {
      return;
    }
    for (const [topic, subId] of this.#resolvedSubscriptionsByTopic) {
      this.#client.unsubscribe(subId);
      this.#resolvedSubscriptionsById.delete(subId);
      this.#resolvedSubscriptionsByTopic.delete(topic);
      this.#unresolvedSubscriptions.add(topic);
    }
    this.#appliedSubscriptionRevision = undefined;
  }

  #startParameterObservation(): void {
    if (!this.#client || this.#parked || this.#getParameterInterval != undefined) {
      return;
    }
    this.#client.getParameters([], GET_ALL_PARAMS_REQUEST_ID);
    this.#getParameterInterval = setInterval(() => {
      this.#client?.getParameters([], GET_ALL_PARAMS_REQUEST_ID);
    }, GET_ALL_PARAMS_PERIOD_MS);
  }

  #cancelPendingAssets(): void {
    for (const [requestId, callback] of this.#fetchAssetRequests) {
      callback({
        op: BinaryOpcode.FETCH_ASSET_RESPONSE,
        status: FetchAssetStatus.ERROR,
        requestId,
        error: "View parked",
      });
    }
    this.#fetchAssetRequests.clear();
    this.#fetchedAssets.clear();
  }

  #rejectPendingServiceCalls(client?: FoxgloveClient): void {
    for (const [id, pending] of this.#serviceResponseCbs) {
      if (client && pending.client !== client) {
        continue;
      }
      this.#serviceResponseCbs.delete(id);
      pending.reject(new Error("WebSocket connection closed before the service response"));
    }
  }

  #hasPendingServiceCalls(client: FoxgloveClient): boolean {
    return [...this.#serviceResponseCbs.values()].some((pending) => pending.client === client);
  }

  #finishServiceCalls(client: FoxgloveClient): void {
    if (this.#hasPendingServiceCalls(client)) {
      return;
    }
    const socket = this.#operationSockets.get(client);
    if (socket) {
      this.#operationSockets.delete(client);
      client.close();
      if (socket instanceof WorkerSocketAdapter) {
        socket.terminate();
      }
    } else if (this.#parked && this.#client === client) {
      this.#closeParkedSocket();
    }
  }

  #closeParkedSocket(): void {
    if (this.#openTimeout != undefined) {
      clearTimeout(this.#openTimeout);
      this.#openTimeout = undefined;
    }
    if (this.#connectionAttemptTimeout != undefined) {
      clearTimeout(this.#connectionAttemptTimeout);
      this.#connectionAttemptTimeout = undefined;
    }
    const client = this.#client;
    const socket = this.#socket;
    this.#client = undefined;
    this.#socket = undefined;
    client?.close();
    if (socket instanceof WorkerSocketAdapter) {
      socket.terminate();
    }
    this.#resolvedSubscriptionsById.clear();
    this.#resolvedSubscriptionsByTopic.clear();
    this.#unresolvedSubscriptions = new Set(this.#subscriptionTopics);
    this.#appliedSubscriptionRevision = undefined;
  }

  public setPublishers(publishers: AdvertiseOptions[]): void {
    // Filter out duplicates.
    const uniquePublications = _.uniqWith(publishers, _.isEqual);
    if (!_.isEqual(uniquePublications, this.#publishers)) {
      this.#publishers = uniquePublications;
      this.#publisherRevision++;
    }

    // Save publications and return early if we are not connected or the advertise capability is missing.
    if (
      !this.#client ||
      this.#closed ||
      this.#parked ||
      this.#presence !== PlayerPresence.PRESENT ||
      !this.#playerCapabilities.includes(PLAYER_CAPABILITIES.advertise)
    ) {
      return;
    }
    if (this.#appliedPublisherRevision === this.#publisherRevision) {
      return;
    }

    // Determine new & removed publications.
    const currentPublications = Array.from(this.#publicationsByTopic.values());
    const removedPublications = currentPublications.filter((channel) => {
      return (
        uniquePublications.find(
          ({ topic, schemaName }) => channel.topic === topic && channel.schemaName === schemaName,
        ) == undefined
      );
    });
    const newPublications = uniquePublications.filter(({ topic, schemaName }) => {
      return (
        currentPublications.find(
          (publication) => publication.topic === topic && publication.schemaName === schemaName,
        ) == undefined
      );
    });

    // Unadvertise removed channels.
    for (const channel of removedPublications) {
      this.#unadvertiseChannel(channel);
    }

    // Advertise new channels.
    for (const publication of newPublications) {
      this.#advertiseChannel(publication);
    }
    this.#appliedPublisherRevision = this.#publisherRevision;

    if (removedPublications.length > 0 || newPublications.length > 0) {
      this.#emitState();
    }
  }

  public setParameter(key: string, value: ParameterValue): void {
    if (!this.#client) {
      throw new Error(`Attempted to set parameters without a valid Foxglove WebSocket connection`);
    }

    log.debug(`FoxgloveWebSocketPlayer.setParameter(key=${key}, value=${JSON.stringify(value)})`);
    const isByteArray = value instanceof Uint8Array;
    const paramValueToSent = isByteArray ? btoa(textDecoder.decode(value)) : value;
    this.#client.setParameters(
      [
        {
          name: key,
          value: paramValueToSent as Parameter["value"],
          type: isByteArray ? "byte_array" : this.#parameterTypeByName.get(key),
        },
      ],
      uuidv4(),
    );

    // Pre-actively update our parameter map, such that a change is detected if our update failed
    this.#parameters.set(key, value);
    this.#emitState();
  }

  public publish({ topic, msg }: PublishPayload): void {
    if (!this.#client) {
      throw new Error(`Attempted to publish without a valid Foxglove WebSocket connection`);
    }

    const clientChannel = this.#publicationsByTopic.get(topic);
    if (!clientChannel) {
      throw new Error(`Tried to publish on topic '${topic}' that has not been advertised before.`);
    }

    if (clientChannel.encoding === "json") {
      // Ensure that typed arrays are encoded as arrays and not objects.
      const replacer = (_key: string, value: unknown) => {
        return ArrayBuffer.isView(value)
          ? Array.from(value as unknown as ArrayLike<unknown>)
          : value;
      };
      const message = Buffer.from(JSON.stringify(msg, replacer) ?? "");
      this.#client.sendMessage(clientChannel.id, new Uint8Array(message));
    } else if (
      ROS_ENCODINGS.includes(clientChannel.encoding) &&
      clientChannel.messageWriter != undefined
    ) {
      const message = clientChannel.messageWriter.writeMessage(msg);
      this.#client.sendMessage(clientChannel.id, message);
    }
  }

  public async callService(serviceName: string, request: unknown): Promise<unknown> {
    if (!this.#client) {
      throw new Error(
        `Attempted to call service ${serviceName} without a valid Foxglove WebSocket connection.`,
      );
    }

    if (request == undefined || typeof request !== "object") {
      throw new Error("FoxgloveWebSocketPlayer#callService request must be an object.");
    }

    const resolvedService = this.#servicesByName.get(serviceName);
    if (!resolvedService) {
      throw new Error(
        `Tried to call service '${serviceName}' that has not been advertised before.`,
      );
    }

    const { service, parsedResponse, requestMessageWriter } = resolvedService;

    const requestMsgEncoding = service.request?.encoding ?? this.#serviceCallEncoding!;
    const serviceCallRequest: ServiceCallPayload = {
      serviceId: service.id,
      callId: ++this.#nextServiceCallId,
      encoding: requestMsgEncoding,
      data: new DataView(new Uint8Array().buffer),
    };

    const client = this.#client;
    const message = requestMessageWriter.writeMessage(request);
    serviceCallRequest.data = new DataView(message.buffer);
    client.sendServiceCallRequest(serviceCallRequest);

    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      this.#serviceResponseCbs.set(serviceCallRequest.callId, {
        client,
        reject,
        response: (response: ServiceCallResponse) => {
          try {
            const data = parsedResponse.deserialize(response.data);
            resolve(data as Record<string, unknown>);
          } catch (error: unknown) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
      });
    });
  }

  public async fetchAsset(uri: string): Promise<Asset> {
    if (this.#parked) {
      throw new Error(`Attempted to fetch asset ${uri} while the view is parked.`);
    }
    if (!this.#client) {
      throw new Error(
        `Attempted to fetch assset ${uri} without a valid Foxglove WebSocket connection.`,
      );
    } else if (!this.#serverCapabilities.includes(ServerCapability.assets)) {
      throw new Error(`Fetching assets (${uri}) is not supported for FoxgloveWebSocketPlayer`);
    }

    let promise = this.#fetchedAssets.get(uri);
    if (promise) {
      return await promise;
    }

    promise = new Promise<Asset>((resolve, reject) => {
      const fetchedAsset = this.#fetchedAssets.get(uri);
      if (fetchedAsset) {
        resolve(fetchedAsset);
        return;
      }

      const assetRequestId = ++this.#nextAssetRequestId;
      this.#fetchAssetRequests.set(assetRequestId, (response) => {
        if (response.status === FetchAssetStatus.SUCCESS) {
          const newAsset: Asset = {
            uri,
            data: new Uint8Array(
              response.data.buffer,
              response.data.byteOffset,
              response.data.byteLength,
            ),
          };
          resolve(newAsset);
        } else {
          reject(new Error(`Failed to fetch asset: ${response.error}`));
        }
      });
      this.#client?.fetchAsset(uri, assetRequestId);
    });

    this.#fetchedAssets.set(uri, promise);
    return await promise;
  }

  public setGlobalVariables(): void {}

  public getBatchIterator(): undefined {
    // FoxgloveWebSocketPlayer does not support batch iteration
    return undefined;
  }

  // Return the current time
  //
  // For servers which publish a clock, we return that time. If the server disconnects we continue
  // to return the last known time. For servers which do not publish a clock, we use wall time.
  #getCurrentTime(): Time {
    // If the server does not publish the time, then we set the clock time to realtime as long as
    // the server is connected. When the server is not connected, time stops.
    if (!this.#serverPublishesTime) {
      this.#clockTime =
        this.#presence === PlayerPresence.PRESENT ? fromMillis(Date.now()) : this.#clockTime;
    }

    return this.#clockTime ?? ZERO_TIME;
  }

  #setupPublishers(): void {
    this.#alerts.removeAlerts((id) => id.startsWith("pub:"));
    this.setPublishers(this.#publishers);
  }

  #advertiseChannel(publication: AdvertiseOptions) {
    if (!this.#client) {
      return;
    }

    const encoding = this.#supportedEncodings
      ? this.#supportedEncodings.find((e) => SUPPORTED_PUBLICATION_ENCODINGS.includes(e))
      : FALLBACK_PUBLICATION_ENCODING;

    const { topic, schemaName, options } = publication;

    const encodingAlertId = `pub:encoding:${topic}`;
    const msgdefAlertId = `pub:msgdef:${topic}`;

    if (!encoding) {
      this.#alerts.addAlert(encodingAlertId, {
        severity: "warn",
        message: `Cannot advertise topic '${topic}': Server does not support one of the following encodings for client-side publishing: ${SUPPORTED_PUBLICATION_ENCODINGS}`,
      });
      return;
    }

    let messageWriter: Publication["messageWriter"] = undefined;
    if (ROS_ENCODINGS.includes(encoding)) {
      // Try to retrieve the ROS message definition for this topic
      let msgdef: MessageDefinition[];
      try {
        const datatypes =
          (options?.["datatypes"] as MessageDefinitionMap | undefined) ?? this.#datatypes;
        if (!(datatypes instanceof Map)) {
          throw new Error("Datatypes option must be a map");
        }
        msgdef = rosDatatypesToMessageDefinition(datatypes, schemaName);
      } catch (error) {
        log.debug(error);
        this.#alerts.addAlert(msgdefAlertId, {
          severity: "warn",
          message: `Unknown message definition for "${topic}"`,
          tip: `Try subscribing to the topic "${topic}" before publishing to it`,
        });
        return;
      }

      messageWriter =
        encoding === "ros1" ? new Ros1MessageWriter(msgdef) : new Ros2MessageWriter(msgdef);
    }

    const channelId = this.#client.advertise({ topic, encoding, schemaName });
    this.#publicationsByTopic.set(topic, {
      id: channelId,
      topic,
      encoding,
      schemaName,
      messageWriter,
    });

    for (const alertId of [encodingAlertId, msgdefAlertId]) {
      if (this.#alerts.hasAlert(alertId)) {
        this.#alerts.removeAlert(alertId);
      }
    }
  }

  #unadvertiseChannel(channel: Publication) {
    if (!this.#client) {
      return;
    }

    this.#client.unadvertise(channel.id);
    this.#publicationsByTopic.delete(channel.topic);
    const alertIds = [`pub:encoding:${channel.topic}`, `pub:msgdef:${channel.topic}`];
    for (const alertId of alertIds) {
      if (this.#alerts.hasAlert(alertId)) {
        this.#alerts.removeAlert(alertId);
      }
    }
  }

  #resetSessionState(): void {
    // A new connection/session invalidates renderer history even when the
    // publisher's clock moves forward and its session id is unchanged.
    this.#numTimeSeeks++;
    this.#startTime = undefined;
    this.#endTime = undefined;
    this.#clockTime = undefined;
    this.#topicsStats = new Map();
    this.#frequencyObservations.clear();
    this.#parsedMessages.clear();
    this.#receivedBytes = 0;
    this.#alerts.clear();
    this.#parameters = new Map();
    this.#fetchedAssets.clear();
    for (const [requestId, callback] of this.#fetchAssetRequests) {
      callback({
        op: BinaryOpcode.FETCH_ASSET_RESPONSE,
        status: FetchAssetStatus.ERROR,
        requestId,
        error: "WebSocket connection reset",
      });
    }
    this.#fetchAssetRequests.clear();
    this.#parameterTypeByName.clear();
    this.#messageSizeEstimateByTopic = {};
  }

  #updateDataTypes(datatypes: MessageDefinitionMap): void {
    let updatedDatatypes: MessageDefinitionMap | undefined = undefined;
    const maybeRos = ["ros1", "ros2"].includes(this.#profile ?? "");
    for (const [name, types] of datatypes) {
      const knownTypes = this.#datatypes.get(name);
      if (knownTypes && !isMsgDefEqual(types, knownTypes)) {
        this.#alerts.addAlert(`schema-changed-${name}`, {
          message: `Definition of schema '${name}' has changed during the server's runtime`,
          severity: "error",
        });
      } else {
        updatedDatatypes ??= new Map(this.#datatypes);
        updatedDatatypes.set(name, types);

        const fullTypeName = dataTypeToFullName(name);
        if (maybeRos && fullTypeName !== name) {
          updatedDatatypes.set(fullTypeName, {
            ...types,
            name: types.name ? dataTypeToFullName(types.name) : undefined,
          });
        }
      }
    }
    if (updatedDatatypes != undefined) {
      this.#datatypes = updatedDatatypes; // Signal that datatypes changed.
    }
  }
}
