import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  LayoutChangeEvent,
  PanResponder,
  Platform,
  SafeAreaView,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  Vibration,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as ImagePicker from "expo-image-picker";
import { manipulateAsync, SaveFormat } from "expo-image-manipulator";
import * as FileSystem from "expo-file-system";
import * as Clipboard from "expo-clipboard";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  buildPlateFromManualEdit,
  DetectedPlate,
  scanImageWithMlKit,
} from "./services/plateOcr";

const HISTORY_STORAGE_KEY = "@mlkit_plate_history_v1";
const MAX_HISTORY = 50;

type ScanSource = "Live Camera" | "Full Photo" | "Draw-to-Focus";

interface HistoryEntry {
  id: string;
  formatted: string;
  stateName: string;
  scannedAt: string;
  latencyMs: number;
  source: ScanSource;
}

interface DrawPoint {
  x: number;
  y: number;
}

interface DrawnRegion {
  id: string;
  points: DrawPoint[];
  box: { x: number; y: number; w: number; h: number };
  matchedPlate?: string;
}

function formatTime(date: Date): string {
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = date.toLocaleDateString([], { day: "2-digit", month: "short" });
  return `${time} \u2022 ${day}`;
}

function getBoundingBox(pts: DrawPoint[]): { x: number; y: number; w: number; h: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    x: minX,
    y: minY,
    w: Math.max(1, maxX - minX),
    h: Math.max(1, maxY - minY),
  };
}

export default function App() {
  const [mode, setMode] = useState<"live" | "photo">("live");
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView | null>(null);

  const [scrollEnabled, setScrollEnabled] = useState<boolean>(true);
  const [liveActive, setLiveActive] = useState<boolean>(true);
  const [torchOn, setTorchOn] = useState<boolean>(false);

  // Photo & Draw-to-Focus state
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [imageDims, setImageDims] = useState<{ width: number; height: number } | null>(null);
  const [canvasLayout, setCanvasLayout] = useState<{ width: number; height: number }>({
    width: 320,
    height: 280,
  });
  const [drawEnabled, setDrawEnabled] = useState<boolean>(true);
  const [activeStroke, setActiveStroke] = useState<DrawPoint[]>([]);
  const [drawnRegions, setDrawnRegions] = useState<DrawnRegion[]>([]);

  // Output & Interactive Card state
  const [lastLatencyMs, setLastLatencyMs] = useState<number | null>(null);
  const [lastSource, setLastSource] = useState<ScanSource>("Live Camera");
  const [detectedPlates, setDetectedPlates] = useState<DetectedPlate[]>([]);
  const [rawLines, setRawLines] = useState<string[]>([]);
  const [showRawInspector, setShowRawInspector] = useState<boolean>(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState<string>("");

  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historyQuery, setHistoryQuery] = useState<string>("");

  const strokeRef = useRef<DrawPoint[]>([]);
  const drawEnabledRef = useRef<boolean>(drawEnabled);
  const photoUriRef = useRef<string | null>(photoUri);
  const imageDimsRef = useRef<{ width: number; height: number } | null>(imageDims);
  const canvasLayoutRef = useRef<{ width: number; height: number }>(canvasLayout);

  useEffect(() => {
    drawEnabledRef.current = drawEnabled;
  }, [drawEnabled]);

  useEffect(() => {
    photoUriRef.current = photoUri;
  }, [photoUri]);

  useEffect(() => {
    imageDimsRef.current = imageDims;
  }, [imageDims]);

  useEffect(() => {
    canvasLayoutRef.current = canvasLayout;
  }, [canvasLayout]);

  useEffect(() => {
    AsyncStorage.getItem(HISTORY_STORAGE_KEY)
      .then((raw) => {
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) setHistory(parsed);
        }
      })
      .catch(() => {});
  }, []);

  const persistHistory = (next: HistoryEntry[]) => {
    setHistory(next);
    AsyncStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(next)).catch(() => {});
  };

  const recordMatches = async (
    plates: DetectedPlate[],
    latencyMs: number,
    source: ScanSource
  ) => {
    if (!plates.length) return;
    const now = Date.now();
    Vibration.vibrate(45);

    const newEntries: HistoryEntry[] = plates.map((p, idx) => ({
      id: `${now}-${idx}`,
      formatted: p.formatted,
      stateName: p.stateName,
      scannedAt: formatTime(new Date()),
      latencyMs,
      source,
    }));

    setHistory((prev) => {
      const incomingSet = new Set(plates.map((p) => p.formatted));
      const filtered = prev.filter((item) => !incomingSet.has(item.formatted));
      const updated = [...newEntries, ...filtered].slice(0, MAX_HISTORY);
      AsyncStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(updated)).catch(() => {});
      return updated;
    });
  };

  // Silent single-shot auto-capture loop: locks on first valid plate and switches off automatically
  useEffect(() => {
    if (mode !== "live" || !liveActive || !permission?.granted) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scanFrame = async () => {
      if (cancelled) return;
      try {
        if (cameraRef.current) {
          const frame = await cameraRef.current.takePictureAsync({
            quality: 0.45,
            skipProcessing: true,
            shutterSound: false,
          });
          if (frame?.uri && !cancelled) {
            const res = await scanImageWithMlKit(frame.uri);
            FileSystem.deleteAsync(frame.uri, { idempotent: true }).catch(() => {});
            if (!cancelled) {
              setLastLatencyMs(res.latencyMs);
              if (res.plates.length > 0) {
                // Stop scanning immediately and keep only the first plate detected
                cancelled = true;
                const firstPlate = [res.plates[0]];
                setLiveActive(false);
                setDetectedPlates(firstPlate);
                setRawLines(res.rawLines);
                setLastSource("Live Camera");
                await recordMatches(firstPlate, res.latencyMs, "Live Camera");
                return;
              }
            }
          }
        }
      } catch {
        // Ignore transient camera frame busy errors
      } finally {
        if (!cancelled) {
          timer = setTimeout(scanFrame, 280);
        }
      }
    };

    timer = setTimeout(scanFrame, 450);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [mode, liveActive, permission?.granted]);

  const handleNewScan = () => {
    setDetectedPlates([]);
    setRawLines([]);
    setPhotoUri(null);
    setImageDims(null);
    setDrawnRegions([]);
    setActiveStroke([]);
    setLastLatencyMs(null);
    setEditingIndex(null);
    setShowRawInspector(false);
    setCopiedId(null);
    if (mode === "live") {
      setLiveActive(true);
    }
  };

  const handleFreezeFrameForDraw = async () => {
    if (!cameraRef.current) return;
    try {
      const snap = await cameraRef.current.takePictureAsync({
        quality: 0.9,
        skipProcessing: true,
        shutterSound: false,
      });
      if (snap?.uri) {
        setTorchOn(false);
        setLiveActive(false);
        setMode("photo");
        setDrawEnabled(true);
        setDrawnRegions([]);
        setActiveStroke([]);
        setDetectedPlates([]);
        setPhotoUri(snap.uri);
        if (snap.width && snap.height) {
          setImageDims({ width: snap.width, height: snap.height });
        } else {
          Image.getSize(
            snap.uri,
            (w, h) => setImageDims({ width: w, height: h }),
            () => {}
          );
        }
      }
    } catch {
      Alert.alert("Capture Error", "Unable to capture frame right now.");
    }
  };

  const analyzeFullPhoto = async (
    uri: string,
    knownDims?: { width: number; height: number }
  ) => {
    setPhotoUri(uri);
    setDrawnRegions([]);
    setActiveStroke([]);
    setDetectedPlates([]);
    setRawLines([]);
    setEditingIndex(null);
    setIsBusy(true);

    if (knownDims) {
      setImageDims(knownDims);
    } else {
      Image.getSize(
        uri,
        (w, h) => setImageDims({ width: w, height: h }),
        () => {}
      );
    }

    try {
      const res = await scanImageWithMlKit(uri);
      setLastLatencyMs(res.latencyMs);
      setLastSource("Full Photo");
      setRawLines(res.rawLines);

      if (res.plates.length === 0) {
        const previewRaw = res.rawLines.slice(0, 5).join(" | ") || "none";
        Alert.alert(
          "No Plate Matched Yet",
          `ML Kit (${res.latencyMs}ms) read: ${previewRaw}\n\nTip: Draw a circle around the number plate with your finger to zoom-scan it directly.`
        );
        return;
      }
      setDetectedPlates(res.plates);
      await recordMatches(res.plates, res.latencyMs, "Full Photo");
    } catch (err: any) {
      Alert.alert("Scan Error", err?.message || "Failed to analyze photo.");
    } finally {
      setIsBusy(false);
    }
  };

  const scanDrawnRegion = async (region: DrawnRegion) => {
    const uri = photoUriRef.current;
    const dims = imageDimsRef.current;
    const layout = canvasLayoutRef.current;
    if (!uri || !dims || layout.width <= 0 || layout.height <= 0) return;

    // Map screen coordinates inside resizeMode="contain" canvas to actual image pixels
    const scale = Math.min(layout.width / dims.width, layout.height / dims.height);
    const renderedW = dims.width * scale;
    const renderedH = dims.height * scale;
    const offsetX = (layout.width - renderedW) / 2;
    const offsetY = (layout.height - renderedH) / 2;

    const minX = Math.max(offsetX, Math.min(offsetX + renderedW, region.box.x));
    const maxX = Math.max(offsetX, Math.min(offsetX + renderedW, region.box.x + region.box.w));
    const minY = Math.max(offsetY, Math.min(offsetY + renderedH, region.box.y));
    const maxY = Math.max(offsetY, Math.min(offsetY + renderedH, region.box.y + region.box.h));

    const rawW = (maxX - minX) / scale;
    const rawH = (maxY - minY) / scale;
    if (rawW < 24 || rawH < 14) return;

    // Add 18% horizontal & 24% vertical margin so tight circles never clip edge characters
    const padX = rawW * 0.18;
    const padY = rawH * 0.24;
    const originX = Math.max(0, Math.floor((minX - offsetX) / scale - padX));
    const originY = Math.max(0, Math.floor((minY - offsetY) / scale - padY));
    const cropW = Math.min(dims.width - originX, Math.ceil(rawW + padX * 2));
    const cropH = Math.min(dims.height - originY, Math.ceil(rawH + padY * 2));

    setIsBusy(true);
    setEditingIndex(null);
    try {
      const cropped = await manipulateAsync(
        uri,
        [{ crop: { originX, originY, width: cropW, height: cropH } }],
        { compress: 0.95, format: SaveFormat.JPEG }
      );

      const res = await scanImageWithMlKit(cropped.uri);
      FileSystem.deleteAsync(cropped.uri, { idempotent: true }).catch(() => {});

      setLastLatencyMs(res.latencyMs);
      setLastSource("Draw-to-Focus");
      setRawLines(res.rawLines);

      if (res.plates.length === 0) {
        const previewRaw = res.rawLines.slice(0, 4).join(" | ") || "none";
        Alert.alert(
          "No Plate Found in Circle",
          `Cropped OCR (${res.latencyMs}ms) read: ${previewRaw}\n\nTry drawing a slightly wider circle around the plate.`
        );
        return;
      }

      const primaryPlate = res.plates[0].formatted;
      setDrawnRegions((prev) =>
        prev.map((r) => (r.id === region.id ? { ...r, matchedPlate: primaryPlate } : r))
      );

      setDetectedPlates((prev) => {
        const map = new Map<string, DetectedPlate>();
        prev.forEach((p) => map.set(p.formatted, p));
        res.plates.forEach((p) => map.set(p.formatted, p));
        return Array.from(map.values());
      });

      await recordMatches(res.plates, res.latencyMs, "Draw-to-Focus");
    } catch (err: any) {
      Alert.alert("Crop Scan Error", err?.message || "Failed to scan circled region.");
    } finally {
      setIsBusy(false);
    }
  };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () =>
        drawEnabledRef.current && photoUriRef.current !== null,
      onMoveShouldSetPanResponder: () =>
        drawEnabledRef.current && photoUriRef.current !== null,
      onPanResponderGrant: (evt) => {
        setScrollEnabled(false);
        const { locationX, locationY } = evt.nativeEvent;
        const startPt = { x: locationX, y: locationY };
        strokeRef.current = [startPt];
        setActiveStroke([startPt]);
      },
      onPanResponderMove: (evt) => {
        const { locationX, locationY } = evt.nativeEvent;
        const pts = strokeRef.current;
        const last = pts[pts.length - 1];
        if (!last || Math.hypot(locationX - last.x, locationY - last.y) >= 6) {
          const nextPts = [...pts, { x: locationX, y: locationY }];
          strokeRef.current = nextPts;
          setActiveStroke(nextPts);
        }
      },
      onPanResponderRelease: () => {
        setScrollEnabled(true);
        const pts = strokeRef.current;
        strokeRef.current = [];
        setActiveStroke([]);

        if (pts.length >= 3) {
          const box = getBoundingBox(pts);
          if (box.w >= 18 && box.h >= 12) {
            const newRegion: DrawnRegion = {
              id: `${Date.now()}`,
              points: pts,
              box,
            };
            setDrawnRegions((prev) => [...prev, newRegion]);
            scanDrawnRegion(newRegion);
          }
        }
      },
      onPanResponderTerminate: () => {
        setScrollEnabled(true);
        strokeRef.current = [];
        setActiveStroke([]);
      },
    })
  ).current;

  const handleCanvasLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    setCanvasLayout({ width, height });
  };

  const handleRemoveDrawnRegion = (id: string) => {
    setDrawnRegions((prev) => prev.filter((r) => r.id !== id));
  };

  const handleClearCircles = () => {
    setDrawnRegions([]);
    setActiveStroke([]);
  };

  const handlePickPhoto = async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert("Permission Required", "Gallery permission is needed to select photos.");
      return;
    }
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      quality: 1,
    });
    if (!res.canceled && res.assets?.[0]) {
      const asset = res.assets[0];
      const dims =
        asset.width && asset.height ? { width: asset.width, height: asset.height } : undefined;
      await analyzeFullPhoto(asset.uri, dims);
    }
  };

  const handleCapturePhoto = async () => {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      Alert.alert("Permission Required", "Camera permission is needed to take photos.");
      return;
    }
    const res = await ImagePicker.launchCameraAsync({
      mediaTypes: ["images"],
      quality: 1,
    });
    if (!res.canceled && res.assets?.[0]) {
      const asset = res.assets[0];
      const dims =
        asset.width && asset.height ? { width: asset.width, height: asset.height } : undefined;
      await analyzeFullPhoto(asset.uri, dims);
    }
  };

  const handleStartEdit = (idx: number, currentFormatted: string) => {
    setEditingIndex(idx);
    setEditDraft(currentFormatted);
  };

  const handleSaveEdit = async (idx: number) => {
    const updatedPlate = buildPlateFromManualEdit(editDraft);
    setDetectedPlates((prev) =>
      prev.map((item, i) => (i === idx ? updatedPlate : item))
    );
    setEditingIndex(null);
    await recordMatches([updatedPlate], lastLatencyMs ?? 0, lastSource);
  };

  const handleSharePlate = async (plate: DetectedPlate) => {
    try {
      await Share.share({
        message: `Vehicle Plate: ${plate.formatted} (${plate.stateName})\nCompact: ${plate.compact}\nScanned Offline via Plate Scanner`,
      });
    } catch {}
  };

  const handleCopy = async (text: string, id: string) => {
    await Clipboard.setStringAsync(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 2000);
  };

  const handleCopyAllHistory = async () => {
    if (!history.length) return;
    const listText = history
      .map((item, idx) => `${idx + 1}. ${item.formatted} (${item.stateName})`)
      .join("\n");
    await handleCopy(listText, "copy-all");
  };

  const handleDeleteHistoryItem = (id: string) => {
    const next = history.filter((item) => item.id !== id);
    persistHistory(next);
  };

  const handleClearHistory = () => {
    Alert.alert("Clear Scan History", "Delete all saved vehicle plate scans?", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Clear All",
        style: "destructive",
        onPress: () => {
          setHistory([]);
          setHistoryQuery("");
          AsyncStorage.removeItem(HISTORY_STORAGE_KEY).catch(() => {});
        },
      },
    ]);
  };

  const filteredHistory = useMemo(() => {
    const q = historyQuery.trim().toUpperCase();
    if (!q) return history;
    return history.filter(
      (item) =>
        item.formatted.replace(/\s+/g, "").includes(q.replace(/\s+/g, "")) ||
        item.formatted.includes(q) ||
        item.stateName.toUpperCase().includes(q)
    );
  }, [history, historyQuery]);

  const activeStrokeBox = activeStroke.length >= 2 ? getBoundingBox(activeStroke) : null;
  const hasActiveScan = detectedPlates.length > 0 || photoUri !== null;

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="dark" />
      <ScrollView
        contentContainerStyle={styles.container}
        scrollEnabled={scrollEnabled}
        keyboardShouldPersistTaps="handled"
        bounces={false}
      >
        <View style={styles.headerRow}>
          <View style={styles.headerTextWrap}>
            <Text style={styles.title}>Offline Plate Scanner</Text>
            <Text style={styles.subtitle}>
              100% On-Device {"\u2022"} Bundled ML Kit {"\u2022"} Zero Server Calls
            </Text>
          </View>
          {hasActiveScan && (
            <TouchableOpacity style={styles.topNewScanBtn} onPress={handleNewScan}>
              <Text style={styles.topNewScanText}>+ New Scan</Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Mode Switcher */}
        <View style={styles.tabRow}>
          <TouchableOpacity
            style={[styles.tabBtn, mode === "live" && styles.tabBtnActive]}
            onPress={() => setMode("live")}
          >
            <Text style={[styles.tabText, mode === "live" && styles.tabTextActive]}>
              Live Real-Time Scan
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.tabBtn, mode === "photo" && styles.tabBtnActive]}
            onPress={() => {
              setTorchOn(false);
              setMode("photo");
            }}
          >
            <Text style={[styles.tabText, mode === "photo" && styles.tabTextActive]}>
              Photo & Draw-to-Focus
            </Text>
          </TouchableOpacity>
        </View>

        {mode === "live" ? (
          <View style={styles.cameraCard}>
            {!permission ? (
              <ActivityIndicator size="large" color="#1D4ED8" />
            ) : !permission.granted ? (
              <View style={styles.permBox}>
                <Text style={styles.permTitle}>Camera Access Needed</Text>
                <Text style={styles.permSub}>
                  Grant camera access to scan vehicle plates in real time offline.
                </Text>
                <TouchableOpacity style={styles.primaryBtn} onPress={requestPermission}>
                  <Text style={styles.btnText}>Enable Camera</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <>
                <CameraView
                  ref={cameraRef}
                  style={styles.cameraView}
                  facing="back"
                  enableTorch={torchOn}
                  animateShutter={false}
                  mute={true}
                />
                <View style={styles.reticleOverlay} pointerEvents="none">
                  <View style={styles.reticleBox}>
                    <Text style={styles.reticleLabel}>
                      {liveActive
                        ? "ALIGN NUMBER PLATE HERE"
                        : "CAPTURED \u2022 TAP NEW SCAN"}
                    </Text>
                  </View>
                </View>
                <View style={styles.cameraControls}>
                  <TouchableOpacity
                    style={[
                      styles.camPill,
                      liveActive ? styles.pillGreen : styles.pillSlate,
                    ]}
                    onPress={() => {
                      if (!liveActive) {
                        setDetectedPlates([]);
                        setRawLines([]);
                        setLastLatencyMs(null);
                      }
                      setLiveActive((v) => !v);
                    }}
                  >
                    <Text style={styles.camPillText}>
                      {liveActive ? "Auto: ON" : "Auto: OFF"}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[
                      styles.camPill,
                      torchOn ? styles.pillAmber : styles.pillSlate,
                    ]}
                    onPress={() => setTorchOn((t) => !t)}
                  >
                    <Text style={styles.camPillText}>
                      {torchOn ? "Flash: ON" : "Flash: OFF"}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.camPill, styles.pillBlue]}
                    onPress={handleFreezeFrameForDraw}
                  >
                    <Text style={styles.camPillText}>Freeze & Draw</Text>
                  </TouchableOpacity>
                  {lastLatencyMs !== null && (
                    <View style={styles.latencyBadge}>
                      <Text style={styles.latencyText}>{lastLatencyMs}ms</Text>
                    </View>
                  )}
                </View>
              </>
            )}
          </View>
        ) : (
          <View>
            {photoUri && (
              <View style={styles.drawToolbar}>
                <TouchableOpacity
                  style={[
                    styles.toolChip,
                    drawEnabled ? styles.toolChipActive : styles.toolChipInactive,
                  ]}
                  onPress={() => setDrawEnabled((v) => !v)}
                >
                  <Text
                    style={[
                      styles.toolChipText,
                      drawEnabled && styles.toolChipTextActive,
                    ]}
                  >
                    {drawEnabled ? "Draw to Focus: ON" : "Draw to Focus: OFF"}
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.toolChip, styles.toolChipInactive]}
                  onPress={() => analyzeFullPhoto(photoUri, imageDims ?? undefined)}
                  disabled={isBusy}
                >
                  <Text style={styles.toolChipText}>Full Scan</Text>
                </TouchableOpacity>

                {drawnRegions.length > 0 && (
                  <TouchableOpacity
                    style={[styles.toolChip, styles.toolChipDanger]}
                    onPress={handleClearCircles}
                  >
                    <Text style={styles.toolChipDangerText}>
                      Clear ({drawnRegions.length})
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            )}

            <View
              style={styles.photoCard}
              onLayout={handleCanvasLayout}
              {...panResponder.panHandlers}
            >
              {photoUri ? (
                <>
                  <Image
                    source={{ uri: photoUri }}
                    style={styles.photoPreview}
                    resizeMode="contain"
                  />

                  {/* Completed Draw-to-Focus Bounding Boxes */}
                  {drawnRegions.map((reg) => (
                    <View
                      key={reg.id}
                      style={[
                        styles.drawnBox,
                        {
                          left: reg.box.x,
                          top: reg.box.y,
                          width: reg.box.w,
                          height: reg.box.h,
                        },
                      ]}
                    >
                      {reg.matchedPlate && (
                        <View style={styles.drawnTag}>
                          <Text style={styles.drawnTagText}>{reg.matchedPlate}</Text>
                        </View>
                      )}
                      <TouchableOpacity
                        style={styles.drawnCloseBtn}
                        onPress={() => handleRemoveDrawnRegion(reg.id)}
                      >
                        <Text style={styles.drawnCloseText}>{"\u2715"}</Text>
                      </TouchableOpacity>
                    </View>
                  ))}

                  {/* Live Finger Stroke Trail & Selection Box */}
                  {activeStroke.map((pt, idx) => (
                    <View
                      key={`pt-${idx}`}
                      pointerEvents="none"
                      style={[
                        styles.strokeDot,
                        { left: pt.x - 3, top: pt.y - 3 },
                      ]}
                    />
                  ))}
                  {activeStrokeBox && (
                    <View
                      pointerEvents="none"
                      style={[
                        styles.activeDrawBox,
                        {
                          left: activeStrokeBox.x,
                          top: activeStrokeBox.y,
                          width: activeStrokeBox.w,
                          height: activeStrokeBox.h,
                        },
                      ]}
                    />
                  )}

                  {drawEnabled && drawnRegions.length === 0 && activeStroke.length === 0 && (
                    <View style={styles.drawHintPill} pointerEvents="none">
                      <Text style={styles.drawHintText}>
                        Circle any number plate with your finger to focus-scan
                      </Text>
                    </View>
                  )}
                </>
              ) : (
                <View style={styles.permBox}>
                  <Text style={styles.permTitle}>Upload & Draw-to-Focus</Text>
                  <Text style={styles.permSub}>
                    Pick a vehicle photo or take one, then circle any plate with your finger for zoomed OCR.
                  </Text>
                </View>
              )}
            </View>

            <View style={styles.row}>
              <TouchableOpacity
                style={[styles.actionBtn, styles.primaryBtn]}
                onPress={handleCapturePhoto}
                disabled={isBusy}
              >
                <Text style={styles.btnText}>Take Photo</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.actionBtn, styles.slateBtn]}
                onPress={handlePickPhoto}
                disabled={isBusy}
              >
                <Text style={styles.btnText}>Pick From Gallery</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {isBusy && (
          <View style={styles.statusRow}>
            <ActivityIndicator size="small" color="#1D4ED8" />
            <Text style={styles.statusText}>Running offline ML Kit OCR...</Text>
          </View>
        )}

        {/* Interactive Output Cards */}
        {detectedPlates.length > 0 && (
          <View style={styles.resultsSection}>
            <View style={styles.resultsHeader}>
              <Text style={styles.sectionLabel}>
                {detectedPlates.length}{" "}
                {detectedPlates.length === 1 ? "PLATE DETECTED" : "PLATES DETECTED"}
              </Text>
              <View style={styles.metaBadgeRow}>
                <Text style={styles.sourceTag}>{lastSource}</Text>
                {lastLatencyMs !== null && (
                  <Text style={styles.speedTag}>{lastLatencyMs} ms</Text>
                )}
              </View>
            </View>

            {detectedPlates.map((plate, idx) => {
              const formattedId = `fmt-${idx}`;
              const compactId = `cmp-${idx}`;
              const isEditing = editingIndex === idx;

              return (
                <View key={`${plate.formatted}-${idx}`} style={styles.interactiveCard}>
                  {/* HSRP Visual Plate Header */}
                  <TouchableOpacity
                    activeOpacity={0.85}
                    onPress={() => handleCopy(plate.formatted, formattedId)}
                    style={styles.hsrpTopRow}
                  >
                    <View style={styles.hsrpBand}>
                      <View style={styles.hsrpRing} />
                      <Text style={styles.hsrpInd}>IND</Text>
                    </View>
                    <View style={styles.hsrpBody}>
                      {isEditing ? (
                        <View style={styles.editRow}>
                          <TextInput
                            style={styles.editInput}
                            value={editDraft}
                            onChangeText={setEditDraft}
                            autoCapitalize="characters"
                            autoFocus
                          />
                          <TouchableOpacity
                            style={styles.saveEditBtn}
                            onPress={() => handleSaveEdit(idx)}
                          >
                            <Text style={styles.saveEditText}>Save</Text>
                          </TouchableOpacity>
                        </View>
                      ) : (
                        <>
                          <Text
                            style={styles.hsrpPlate}
                            numberOfLines={1}
                            adjustsFontSizeToFit
                          >
                            {plate.formatted}
                          </Text>
                          <Text style={styles.hsrpMeta}>
                            {plate.stateName} {"\u2022"}{" "}
                            {plate.isBharatSeries ? "Bharat (BH) Series" : "HSRP Format"}
                          </Text>
                        </>
                      )}
                    </View>
                  </TouchableOpacity>

                  {/* Interactive Segment Breakdown Chips */}
                  <View style={styles.segmentRow}>
                    <View style={styles.segmentChip}>
                      <Text style={styles.segmentLabel}>
                        {plate.isBharatSeries ? "YEAR" : "STATE"}
                      </Text>
                      <Text style={styles.segmentValue}>{plate.stateCode}</Text>
                    </View>
                    <View style={styles.segmentChip}>
                      <Text style={styles.segmentLabel}>
                        {plate.isBharatSeries ? "SERIES" : "RTO"}
                      </Text>
                      <Text style={styles.segmentValue}>{plate.rtoCode}</Text>
                    </View>
                    <View style={styles.segmentChip}>
                      <Text style={styles.segmentLabel}>CODE</Text>
                      <Text style={styles.segmentValue}>{plate.series}</Text>
                    </View>
                    <View style={styles.segmentChip}>
                      <Text style={styles.segmentLabel}>NUMBER</Text>
                      <Text style={styles.segmentValue}>{plate.regNumber}</Text>
                    </View>
                  </View>

                  {/* Interactive Action Bar */}
                  <View style={styles.cardActionsBar}>
                    <TouchableOpacity
                      style={[
                        styles.cardActionBtn,
                        copiedId === formattedId && styles.cardActionBtnSuccess,
                      ]}
                      onPress={() => handleCopy(plate.formatted, formattedId)}
                    >
                      <Text
                        style={[
                          styles.cardActionText,
                          copiedId === formattedId && styles.cardActionTextSuccess,
                        ]}
                      >
                        {copiedId === formattedId ? "Copied!" : "Copy Plate"}
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={[
                        styles.cardActionBtn,
                        copiedId === compactId && styles.cardActionBtnSuccess,
                      ]}
                      onPress={() => handleCopy(plate.compact, compactId)}
                    >
                      <Text
                        style={[
                          styles.cardActionText,
                          copiedId === compactId && styles.cardActionTextSuccess,
                        ]}
                      >
                        {copiedId === compactId ? "Copied!" : plate.compact}
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={styles.cardActionBtn}
                      onPress={() =>
                        isEditing
                          ? setEditingIndex(null)
                          : handleStartEdit(idx, plate.formatted)
                      }
                    >
                      <Text style={styles.cardActionText}>
                        {isEditing ? "Cancel" : "Edit"}
                      </Text>
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={styles.cardActionBtn}
                      onPress={() => handleSharePlate(plate)}
                    >
                      <Text style={styles.cardActionText}>Share</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              );
            })}

            {rawLines.length > 0 && (
              <View style={styles.rawInspectorWrap}>
                <TouchableOpacity
                  onPress={() => setShowRawInspector((v) => !v)}
                  style={styles.rawToggleRow}
                >
                  <Text style={styles.rawToggleText}>
                    {showRawInspector
                      ? "Hide Raw ML Kit OCR Output \u25B2"
                      : `Inspect Raw ML Kit OCR Output (${rawLines.length} lines) \u25BC`}
                  </Text>
                </TouchableOpacity>
                {showRawInspector && (
                  <View style={styles.rawBox}>
                    <Text style={styles.rawLineText}>{rawLines.join("  |  ")}</Text>
                  </View>
                )}
              </View>
            )}

            <TouchableOpacity
              style={styles.newScanFullBtn}
              onPress={handleNewScan}
              activeOpacity={0.85}
            >
              <Text style={styles.newScanFullText}>New Scan</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* History of Scans */}
        <View style={styles.historySection}>
          <View style={styles.resultsHeader}>
            <Text style={styles.sectionLabel}>HISTORY OF SCANS ({history.length})</Text>
            {history.length > 0 && (
              <View style={styles.historyActions}>
                <TouchableOpacity onPress={handleCopyAllHistory} style={styles.copyAllBtn}>
                  <Text style={styles.copyAllText}>
                    {copiedId === "copy-all" ? "Copied All!" : "Copy All"}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={handleClearHistory}>
                  <Text style={styles.clearText}>Clear</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>

          {history.length >= 3 && (
            <TextInput
              style={styles.searchInput}
              value={historyQuery}
              onChangeText={setHistoryQuery}
              placeholder="Filter history by plate or state (e.g. OD, 2697)..."
              placeholderTextColor="#94A3B8"
              autoCapitalize="characters"
              clearButtonMode="while-editing"
            />
          )}

          {history.length === 0 ? (
            <View style={styles.emptyHistoryBox}>
              <Text style={styles.emptyHistoryTitle}>No Scans Recorded Yet</Text>
              <Text style={styles.emptyHistorySub}>
                Scanned vehicle plates from Live Camera, Photo Upload, or Draw-to-Focus will appear here automatically.
              </Text>
            </View>
          ) : filteredHistory.length === 0 ? (
            <View style={styles.emptyHistoryBox}>
              <Text style={styles.emptyHistorySub}>
                No saved scans match "{historyQuery}".
              </Text>
            </View>
          ) : (
            filteredHistory.map((item) => {
              const isCopied = copiedId === item.id;
              return (
                <TouchableOpacity
                  key={item.id}
                  activeOpacity={0.8}
                  onPress={() => handleCopy(item.formatted, item.id)}
                  style={styles.historyCard}
                >
                  <View style={styles.historyTag}>
                    <Text style={styles.historyTagText}>IND</Text>
                  </View>
                  <View style={styles.historyBody}>
                    <Text style={styles.historyPlate}>{item.formatted}</Text>
                    <Text style={styles.historySub}>
                      {item.stateName} {"\u2022"} {item.source} {"\u2022"} {item.latencyMs}ms {"\u2022"} {item.scannedAt}
                    </Text>
                  </View>
                  <Text style={[styles.copyPill, isCopied && styles.copiedPill]}>
                    {isCopied ? "Copied" : "Copy"}
                  </Text>
                  <TouchableOpacity
                    onPress={() => handleDeleteHistoryItem(item.id)}
                    hitSlop={{ top: 10, bottom: 10, left: 8, right: 10 }}
                    style={styles.deleteItemBtn}
                  >
                    <Text style={styles.deleteItemText}>{"\u2715"}</Text>
                  </TouchableOpacity>
                </TouchableOpacity>
              );
            })
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: "#F4F6F9" },
  container: {
    paddingHorizontal: 18,
    paddingTop: Platform.OS === "android" ? 36 : 16,
    paddingBottom: 36,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 14,
    gap: 10,
  },
  headerTextWrap: { flex: 1 },
  title: { fontSize: 21, fontWeight: "800", color: "#0F172A" },
  subtitle: { fontSize: 11, fontWeight: "700", color: "#059669", marginTop: 2 },
  topNewScanBtn: {
    backgroundColor: "#059669",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
  },
  topNewScanText: { color: "#FFFFFF", fontSize: 12.5, fontWeight: "800" },
  tabRow: {
    flexDirection: "row",
    backgroundColor: "#E2E8F0",
    borderRadius: 12,
    padding: 4,
    marginBottom: 12,
  },
  tabBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 9,
    alignItems: "center",
  },
  tabBtnActive: { backgroundColor: "#FFFFFF" },
  tabText: { fontSize: 13, fontWeight: "700", color: "#475569" },
  tabTextActive: { color: "#0F172A" },
  cameraCard: {
    width: "100%",
    height: 285,
    borderRadius: 16,
    overflow: "hidden",
    backgroundColor: "#0F172A",
    justifyContent: "center",
    alignItems: "center",
    marginBottom: 12,
  },
  cameraView: { width: "100%", height: "100%" },
  reticleOverlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: "center",
    alignItems: "center",
  },
  reticleBox: {
    width: "78%",
    height: 84,
    borderWidth: 2,
    borderColor: "#10B981",
    borderStyle: "dashed",
    borderRadius: 10,
    backgroundColor: "rgba(16, 185, 129, 0.08)",
    justifyContent: "flex-end",
    alignItems: "center",
    paddingBottom: 6,
  },
  reticleLabel: {
    color: "#A7F3D0",
    fontSize: 10.5,
    fontWeight: "800",
    letterSpacing: 0.8,
  },
  cameraControls: {
    position: "absolute",
    bottom: 10,
    left: 10,
    right: 10,
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  camPill: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 999,
  },
  pillGreen: { backgroundColor: "#059669" },
  pillAmber: { backgroundColor: "#D97706" },
  pillBlue: { backgroundColor: "#1D4ED8" },
  pillSlate: { backgroundColor: "rgba(15, 23, 42, 0.82)" },
  camPillText: { color: "#FFFFFF", fontSize: 11.5, fontWeight: "700" },
  latencyBadge: {
    marginLeft: "auto",
    backgroundColor: "rgba(15, 23, 42, 0.82)",
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 999,
  },
  latencyText: { color: "#34D399", fontSize: 11, fontWeight: "800" },
  drawToolbar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginBottom: 8,
  },
  toolChip: {
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 9,
    borderWidth: 1,
  },
  toolChipActive: {
    backgroundColor: "#ECFDF5",
    borderColor: "#10B981",
  },
  toolChipInactive: {
    backgroundColor: "#FFFFFF",
    borderColor: "#CBD5E1",
  },
  toolChipDanger: {
    marginLeft: "auto",
    backgroundColor: "#FEF2F2",
    borderColor: "#FCA5A5",
  },
  toolChipText: { fontSize: 12, fontWeight: "700", color: "#334155" },
  toolChipTextActive: { color: "#047857" },
  toolChipDangerText: { fontSize: 12, fontWeight: "700", color: "#DC2626" },
  photoCard: {
    width: "100%",
    height: 290,
    borderRadius: 16,
    backgroundColor: "#0F172A",
    borderWidth: 1,
    borderColor: "#CBD5E1",
    overflow: "hidden",
    justifyContent: "center",
    alignItems: "center",
    marginBottom: 10,
  },
  photoPreview: { width: "100%", height: "100%" },
  drawnBox: {
    position: "absolute",
    borderWidth: 2,
    borderColor: "#10B981",
    backgroundColor: "rgba(16, 185, 129, 0.14)",
    borderRadius: 6,
  },
  drawnTag: {
    position: "absolute",
    top: -20,
    left: -2,
    backgroundColor: "#059669",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  drawnTagText: { color: "#FFFFFF", fontSize: 10, fontWeight: "800" },
  drawnCloseBtn: {
    position: "absolute",
    top: -9,
    right: -9,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: "#DC2626",
    alignItems: "center",
    justifyContent: "center",
  },
  drawnCloseText: { color: "#FFFFFF", fontSize: 10, fontWeight: "800" },
  strokeDot: {
    position: "absolute",
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: "#34D399",
  },
  activeDrawBox: {
    position: "absolute",
    borderWidth: 2,
    borderStyle: "dashed",
    borderColor: "#34D399",
    backgroundColor: "rgba(52, 211, 153, 0.12)",
    borderRadius: 6,
  },
  drawHintPill: {
    position: "absolute",
    bottom: 10,
    backgroundColor: "rgba(15, 23, 42, 0.85)",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  drawHintText: { color: "#E2E8F0", fontSize: 11.5, fontWeight: "600" },
  permBox: { padding: 24, alignItems: "center" },
  permTitle: { fontSize: 16, fontWeight: "700", color: "#E2E8F0", marginBottom: 4 },
  permSub: { fontSize: 13, color: "#94A3B8", textAlign: "center", marginBottom: 14 },
  row: { flexDirection: "row", gap: 10, marginBottom: 10 },
  actionBtn: {
    flex: 1,
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: "center",
  },
  primaryBtn: {
    backgroundColor: "#1D4ED8",
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: 10,
  },
  slateBtn: { backgroundColor: "#0F172A" },
  btnText: { color: "#FFFFFF", fontWeight: "700", fontSize: 14 },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 8,
  },
  statusText: { color: "#1D4ED8", fontWeight: "600", fontSize: 13 },
  resultsSection: { marginTop: 8 },
  resultsHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 8,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: "800",
    color: "#475569",
    letterSpacing: 0.8,
  },
  metaBadgeRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  sourceTag: {
    fontSize: 11,
    fontWeight: "700",
    color: "#1D4ED8",
    backgroundColor: "#EFF6FF",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
  },
  speedTag: { fontSize: 12, fontWeight: "700", color: "#059669" },
  interactiveCard: {
    backgroundColor: "#FFFFFF",
    borderRadius: 16,
    borderWidth: 2,
    borderColor: "#0F172A",
    overflow: "hidden",
    marginBottom: 12,
  },
  hsrpTopRow: {
    flexDirection: "row",
  },
  hsrpBand: {
    width: 44,
    backgroundColor: "#1D4ED8",
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 14,
    gap: 6,
  },
  hsrpRing: {
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 1.5,
    borderColor: "#93C5FD",
  },
  hsrpInd: { color: "#FFFFFF", fontWeight: "800", fontSize: 11 },
  hsrpBody: { flex: 1, paddingVertical: 12, paddingHorizontal: 14 },
  hsrpPlate: {
    fontSize: 25,
    fontWeight: "800",
    color: "#0F172A",
    letterSpacing: 1.3,
  },
  hsrpMeta: { marginTop: 3, fontSize: 12.5, fontWeight: "600", color: "#475569" },
  editRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  editInput: {
    flex: 1,
    borderWidth: 1.5,
    borderColor: "#1D4ED8",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 18,
    fontWeight: "800",
    color: "#0F172A",
  },
  saveEditBtn: {
    backgroundColor: "#059669",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  saveEditText: { color: "#FFFFFF", fontWeight: "800", fontSize: 13 },
  segmentRow: {
    flexDirection: "row",
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: "#E2E8F0",
    backgroundColor: "#F8FAFC",
  },
  segmentChip: {
    flex: 1,
    alignItems: "center",
    paddingVertical: 7,
    borderRightWidth: 1,
    borderRightColor: "#E2E8F0",
  },
  segmentLabel: { fontSize: 9.5, fontWeight: "800", color: "#64748B", letterSpacing: 0.5 },
  segmentValue: { fontSize: 13.5, fontWeight: "800", color: "#0F172A", marginTop: 1 },
  cardActionsBar: {
    flexDirection: "row",
    padding: 8,
    gap: 6,
    backgroundColor: "#FFFFFF",
  },
  cardActionBtn: {
    flex: 1,
    backgroundColor: "#F1F5F9",
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: "center",
  },
  cardActionBtnSuccess: { backgroundColor: "#DCFCE7" },
  cardActionText: { fontSize: 11.5, fontWeight: "700", color: "#1E293B" },
  cardActionTextSuccess: { color: "#15803D" },
  rawInspectorWrap: { marginBottom: 10 },
  rawToggleRow: { alignItems: "center", paddingVertical: 6 },
  rawToggleText: { fontSize: 12, fontWeight: "700", color: "#64748B" },
  rawBox: {
    backgroundColor: "#0F172A",
    borderRadius: 10,
    padding: 10,
    marginTop: 4,
  },
  rawLineText: { color: "#CBD5E1", fontSize: 11.5, fontFamily: "monospace" },
  newScanFullBtn: {
    backgroundColor: "#059669",
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: "center",
    marginBottom: 4,
  },
  newScanFullText: { color: "#FFFFFF", fontWeight: "800", fontSize: 14.5 },
  historySection: { marginTop: 18 },
  historyActions: { flexDirection: "row", alignItems: "center", gap: 12 },
  copyAllBtn: {
    backgroundColor: "#EFF6FF",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  copyAllText: { color: "#1D4ED8", fontSize: 12, fontWeight: "700" },
  clearText: { fontSize: 12.5, fontWeight: "700", color: "#DC2626" },
  searchInput: {
    backgroundColor: "#FFFFFF",
    borderWidth: 1,
    borderColor: "#CBD5E1",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13.5,
    color: "#0F172A",
    marginBottom: 10,
  },
  emptyHistoryBox: {
    backgroundColor: "#FFFFFF",
    borderWidth: 1,
    borderColor: "#E2E8F0",
    borderRadius: 12,
    padding: 18,
    alignItems: "center",
  },
  emptyHistoryTitle: { fontSize: 14, fontWeight: "700", color: "#334155", marginBottom: 4 },
  emptyHistorySub: { fontSize: 12.5, color: "#64748B", textAlign: "center", lineHeight: 18 },
  historyCard: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#FFFFFF",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#CBD5E1",
    marginBottom: 8,
    overflow: "hidden",
  },
  historyTag: {
    width: 30,
    alignSelf: "stretch",
    backgroundColor: "#1D4ED8",
    alignItems: "center",
    justifyContent: "center",
  },
  historyTagText: { color: "#FFFFFF", fontSize: 9.5, fontWeight: "800" },
  historyBody: { flex: 1, paddingVertical: 10, paddingHorizontal: 12 },
  historyPlate: {
    fontSize: 16,
    fontWeight: "800",
    color: "#0F172A",
    letterSpacing: 0.8,
  },
  historySub: { marginTop: 2, fontSize: 11.5, color: "#64748B" },
  copyPill: {
    backgroundColor: "#EFF6FF",
    color: "#1D4ED8",
    fontSize: 12,
    fontWeight: "700",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
  },
  copiedPill: { backgroundColor: "#DCFCE7", color: "#15803D" },
  deleteItemBtn: {
    paddingHorizontal: 11,
    paddingVertical: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  deleteItemText: { color: "#94A3B8", fontSize: 14, fontWeight: "700" },
});