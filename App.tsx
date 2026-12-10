import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  Platform,
  SafeAreaView,
  ScrollView,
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
import * as FileSystem from "expo-file-system";
import * as Clipboard from "expo-clipboard";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DetectedPlate, scanImageWithMlKit } from "./services/plateOcr";

const HISTORY_STORAGE_KEY = "@mlkit_plate_history_v1";
const MAX_HISTORY = 50;

interface HistoryEntry {
  id: string;
  formatted: string;
  stateName: string;
  scannedAt: string;
  latencyMs: number;
  source: "Live Camera" | "Photo";
}

function formatTime(date: Date): string {
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = date.toLocaleDateString([], { day: "2-digit", month: "short" });
  return `${time} • ${day}`;
}

export default function App() {
  const [mode, setMode] = useState<"live" | "photo">("live");
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView | null>(null);

  const [liveActive, setLiveActive] = useState<boolean>(true);
  const [torchOn, setTorchOn] = useState<boolean>(false);
  const [lastLatencyMs, setLastLatencyMs] = useState<number | null>(null);
  const [detectedPlates, setDetectedPlates] = useState<DetectedPlate[]>([]);
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historyQuery, setHistoryQuery] = useState<string>("");

  const lastRecordedRef = useRef<{ plate: string; ts: number }>({ plate: "", ts: 0 });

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
    source: "Live Camera" | "Photo"
  ) => {
    if (!plates.length) return;
    const primary = plates[0];
    const now = Date.now();
    if (
      source === "Live Camera" &&
      lastRecordedRef.current.plate === primary.formatted &&
      now - lastRecordedRef.current.ts < 4000
    ) {
      return;
    }
    lastRecordedRef.current = { plate: primary.formatted, ts: now };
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

  // Continuous real-time scanning loop when Live Camera tab is active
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
          });
          if (frame?.uri && !cancelled) {
            const res = await scanImageWithMlKit(frame.uri);
            FileSystem.deleteAsync(frame.uri, { idempotent: true }).catch(() => {});
            if (!cancelled) {
              setLastLatencyMs(res.latencyMs);
              if (res.plates.length > 0) {
                setDetectedPlates(res.plates);
                await recordMatches(res.plates, res.latencyMs, "Live Camera");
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
    setPhotoUri(null);
    setLastLatencyMs(null);
    setCopiedId(null);
    lastRecordedRef.current = { plate: "", ts: 0 };
    if (mode === "live") {
      setLiveActive(true);
    }
  };

  const analyzePhotoUri = async (uri: string) => {
    setPhotoUri(uri);
    setDetectedPlates([]);
    setIsBusy(true);
    try {
      const res = await scanImageWithMlKit(uri);
      setLastLatencyMs(res.latencyMs);
      if (res.plates.length === 0) {
        const previewRaw = res.rawLines.slice(0, 5).join(" | ") || "none";
        Alert.alert(
          "No Indian Plate Matched",
          `ML Kit (${res.latencyMs}ms) read: ${previewRaw}\n\nTry a clearer photo with the number plate in focus.`
        );
        return;
      }
      setDetectedPlates(res.plates);
      await recordMatches(res.plates, res.latencyMs, "Photo");
    } catch (err: any) {
      Alert.alert("Scan Error", err?.message || "Failed to analyze photo.");
    } finally {
      setIsBusy(false);
    }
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
      await analyzePhotoUri(res.assets[0].uri);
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
      await analyzePhotoUri(res.assets[0].uri);
    }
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

  const hasActiveScan = detectedPlates.length > 0 || photoUri !== null;

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="dark" />
      <ScrollView
        contentContainerStyle={styles.container}
        keyboardShouldPersistTaps="handled"
        bounces={false}
      >
        <View style={styles.headerRow}>
          <View style={styles.headerTextWrap}>
            <Text style={styles.title}>Offline Plate Scanner</Text>
            <Text style={styles.subtitle}>
              100% On-Device • Bundled ML Kit • Zero Server Calls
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
              Photo Upload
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
                  mute={true}
                />
                <View style={styles.reticleOverlay} pointerEvents="none">
                  <View style={styles.reticleBox}>
                    <Text style={styles.reticleLabel}>ALIGN NUMBER PLATE HERE</Text>
                  </View>
                </View>
                <View style={styles.cameraControls}>
                  <TouchableOpacity
                    style={[
                      styles.camPill,
                      liveActive ? styles.pillGreen : styles.pillSlate,
                    ]}
                    onPress={() => setLiveActive((v) => !v)}
                  >
                    <Text style={styles.camPillText}>
                      {liveActive ? "Auto-Scan: ON" : "Paused"}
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
                  {lastLatencyMs !== null && (
                    <View style={styles.latencyBadge}>
                      <Text style={styles.latencyText}>{lastLatencyMs} ms</Text>
                    </View>
                  )}
                </View>
              </>
            )}
          </View>
        ) : (
          <View>
            <View style={styles.photoCard}>
              {photoUri ? (
                <Image source={{ uri: photoUri }} style={styles.photoPreview} resizeMode="contain" />
              ) : (
                <View style={styles.permBox}>
                  <Text style={styles.permTitle}>Test Any Vehicle Photo</Text>
                  <Text style={styles.permSub}>
                    Pick a gallery image or capture a photo to detect all plates instantly.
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
            <Text style={styles.statusText}>Scanning image offline...</Text>
          </View>
        )}

        {detectedPlates.length > 0 && (
          <View style={styles.resultsSection}>
            <View style={styles.resultsHeader}>
              <Text style={styles.sectionLabel}>
                {detectedPlates.length}{" "}
                {detectedPlates.length === 1 ? "PLATE DETECTED" : "PLATES DETECTED"}
              </Text>
              {lastLatencyMs !== null && (
                <Text style={styles.speedTag}>OCR: {lastLatencyMs} ms</Text>
              )}
            </View>

            {detectedPlates.map((plate, idx) => {
              const cardId = `active-${idx}`;
              const isCopied = copiedId === cardId;
              return (
                <TouchableOpacity
                  key={plate.formatted}
                  activeOpacity={0.85}
                  onPress={() => handleCopy(plate.formatted, cardId)}
                  style={styles.hsrpCard}
                >
                  <View style={styles.hsrpBand}>
                    <View style={styles.hsrpRing} />
                    <Text style={styles.hsrpInd}>IND</Text>
                  </View>
                  <View style={styles.hsrpBody}>
                    <Text style={styles.hsrpPlate} numberOfLines={1} adjustsFontSizeToFit>
                      {plate.formatted}
                    </Text>
                    <Text style={[styles.hsrpMeta, isCopied && styles.copiedMeta]}>
                      {isCopied
                        ? `${plate.stateName} • Copied!`
                        : `${plate.stateName} • Tap to copy`}
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            })}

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
                Scanned vehicle plates from Live Camera or Photo Upload will appear here automatically.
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
                      {item.stateName} • {item.source} • {item.latencyMs}ms • {item.scannedAt}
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
                    <Text style={styles.deleteItemText}>✕</Text>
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
  tabText: { fontSize: 13.5, fontWeight: "700", color: "#475569" },
  tabTextActive: { color: "#0F172A" },
  cameraCard: {
    width: "100%",
    height: 280,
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
    gap: 8,
  },
  camPill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
  },
  pillGreen: { backgroundColor: "#059669" },
  pillAmber: { backgroundColor: "#D97706" },
  pillSlate: { backgroundColor: "rgba(15, 23, 42, 0.8)" },
  camPillText: { color: "#FFFFFF", fontSize: 12, fontWeight: "700" },
  latencyBadge: {
    marginLeft: "auto",
    backgroundColor: "rgba(15, 23, 42, 0.8)",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
  },
  latencyText: { color: "#34D399", fontSize: 11.5, fontWeight: "800" },
  photoCard: {
    width: "100%",
    height: 240,
    borderRadius: 16,
    backgroundColor: "#E2E8F0",
    borderWidth: 1,
    borderColor: "#CBD5E1",
    overflow: "hidden",
    justifyContent: "center",
    alignItems: "center",
    marginBottom: 10,
  },
  photoPreview: { width: "100%", height: "100%" },
  permBox: { padding: 24, alignItems: "center" },
  permTitle: { fontSize: 16, fontWeight: "700", color: "#334155", marginBottom: 4 },
  permSub: { fontSize: 13, color: "#64748B", textAlign: "center", marginBottom: 14 },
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
  resultsSection: { marginTop: 6 },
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
  speedTag: { fontSize: 12, fontWeight: "700", color: "#059669" },
  hsrpCard: {
    flexDirection: "row",
    backgroundColor: "#FFFFFF",
    borderRadius: 14,
    borderWidth: 2,
    borderColor: "#0F172A",
    overflow: "hidden",
    marginBottom: 10,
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
  hsrpBody: { flex: 1, paddingVertical: 14, paddingHorizontal: 16 },
  hsrpPlate: {
    fontSize: 25,
    fontWeight: "800",
    color: "#0F172A",
    letterSpacing: 1.3,
  },
  hsrpMeta: { marginTop: 4, fontSize: 13, fontWeight: "600", color: "#64748B" },
  copiedMeta: { color: "#15803D", fontWeight: "700" },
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