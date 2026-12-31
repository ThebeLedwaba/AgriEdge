#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <DHT.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <math.h>
#include <esp_task_wdt.h>
#if __has_include(<esp_arduino_version.h>)
  #include <esp_arduino_version.h>
#endif

// ===========================================================================
// Pin Definitions
// ===========================================================================
#define I2C_SDA            21
#define I2C_SCL            22
#define DHTPIN             4
#define DHTTYPE            DHT22
#define SOIL_MOISTURE_PIN  34   // ADC1_CH6 (input-only, Wi-Fi safe)
#define WATER_LEVEL_PIN    35   // ADC1_CH7 (input-only, tank level / dry-run interlock)
#define PUMP_RELAY_PIN     26   // Pump relay output
#define ESTOP_PIN          27   // Physical E-stop input (INPUT_PULLUP)
#define LED_GREEN          5
#define LED_RED            2
#define BUZZER             23
#define BUTTON_PIN         18   // Local LCD status/averages toggle button

// Relay polarity (change to LOW/HIGH if using an active-low relay module)
#define PUMP_ON_LEVEL      HIGH
#define PUMP_OFF_LEVEL     LOW

// E-stop wiring polarity:
// Normally-Closed (NC) switch wired between ESTOP_PIN and GND with INPUT_PULLUP:
//   - Healthy closed circuit reads LOW
//   - Button pressed OR wire break opens circuit -> pull-up drives HIGH -> TRIP
// Set ESTOP_TRIPPED_LEVEL to LOW if wiring an active-low E-stop module/opto.
#define ESTOP_TRIPPED_LEVEL HIGH

// ===========================================================================
// Timing, Calibration & Safety Constants
// ===========================================================================
const unsigned long WDT_TIMEOUT_SEC       = 15;     // Task watchdog timeout (s)
const unsigned long SENSOR_INTERVAL_MS    = 2000;   // Sensor sample & telemetry interval
const unsigned long SENSOR_TIMEOUT_MS     = 10000;  // Max gap without valid moisture reading
const unsigned long ESTOP_DEBOUNCE_MS     = 50;     // Debounce window for physical E-stop
const unsigned long WIFI_RETRY_MS         = 10000;  // Non-blocking Wi-Fi reconnect interval
const unsigned long MQTT_RETRY_MS         = 5000;   // Non-blocking MQTT reconnect interval
const unsigned long LCD_MSG_DURATION_MS   = 5000;   // Temporary dashboard LCD message duration
const unsigned int  REQUIRED_LOW_READINGS = 3;      // Consecutive low readings before auto-start

// Analog soil moisture calibration (adjust to match your capacitive/resistive probe)
const int SOIL_ADC_DRY        = 3200;
const int SOIL_ADC_WET        = 1200;
const int SOIL_ADC_FAULT_LOW  = 10;     // Likely short to GND
const int SOIL_ADC_FAULT_HIGH = 4085;   // Likely open/disconnected probe

// Simulated / ADC water tank level interlock (0-100%)
const float MIN_WATER_LEVEL_PCT = 10.0f;

// ===========================================================================
// Wi-Fi & MQTT Config (replace placeholders before flashing)
// ===========================================================================
const char* DEVICE_ID     = "agriedge-01";
const char* WIFI_SSID     = "";
const char* WIFI_PASSWORD = "";
const char* MQTT_BROKER   = "";
const int   MQTT_PORT     = 1883;
const char* TOPIC_DATA    = "greenhouse/data";
const char* TOPIC_CONTROL = "greenhouse/control";
const char* MQTT_CLIENT   = "ESP32_AgriEdge_01";

// ===========================================================================
// Deterministic State Machine Types
// ===========================================================================
enum SystemState {
  STATE_IDLE,
  STATE_WATERING,
  STATE_COOLDOWN,
  STATE_FAULT_LOCKOUT,
  STATE_EMERGENCY_STOP
};

enum OperatingMode {
  MODE_AUTO,
  MODE_MANUAL
};

// ===========================================================================
// Global Objects & Runtime State
// ===========================================================================
LiquidCrystal_I2C lcd(0x27, 16, 2);
DHT dht(DHTPIN, DHTTYPE);
WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);

SystemState   currentState  = STATE_IDLE;
OperatingMode currentMode   = MODE_AUTO;
bool          pumpOn        = false;
bool          estopLatched  = false;
bool          sensorValid   = false;

// Configurable irrigation parameters (defaults per spec)
float         thresholdLow     = 35.0f;  // %
float         thresholdHigh    = 55.0f;  // %
unsigned long maxDurationSec   = 60;     // seconds
unsigned long cooldownSec      = 120;    // seconds

// Secondary environmental alert thresholds (DHT22 continuity)
float thrTemp = 30.0f;
float thrHum  = 40.0f;

// Sensor readings
float         soilMoisture      = NAN;
float         waterLevelPct     = 100.0f;
float         lastTemp          = NAN;
float         lastHum           = NAN;
float         tempSum           = 0.0f;
float         humSum            = 0.0f;
float         avgTemp           = 0.0f;
float         avgHum            = 0.0f;
int           envReadings       = 0;
bool          avgReady          = false;
unsigned int  consecutiveLow    = 0;
int           lastRawSoil       = -1;
unsigned int  identicalSoilCnt  = 0;

// Non-blocking timers
unsigned long lastSensorMs      = 0;
unsigned long lastValidSoilMs   = 0;
unsigned long wateringStartMs   = 0;
unsigned long cooldownStartMs   = 0;
unsigned long lastWifiRetryMs   = 0;
unsigned long lastMqttRetryMs   = 0;
unsigned long lastLcdRefreshMs  = 0;

// Physical E-stop debounce state
bool          estopStableRaw    = false;
bool          estopLastRaw      = false;
unsigned long estopDebounceMs   = 0;

// Audit / telemetry labels
char triggerType[16] = "auto";
char stopReason[24]  = "none";

// Optional manual indicator overrides (do NOT override pump safety!)
bool          buzzerManual  = false;
bool          buzzerState   = false;
bool          ledManual     = false;
bool          ledRedState   = false;
bool          ledGreenState = false;
bool          lcdMsgActive  = false;
unsigned long lcdMsgUntil   = 0;
char          lcdMsgText[17] = "";

// ===========================================================================
// Helpers
// ===========================================================================
const char* stateToString(SystemState s) {
  switch (s) {
    case STATE_IDLE:           return "IDLE";
    case STATE_WATERING:       return "WATERING";
    case STATE_COOLDOWN:       return "COOLDOWN";
    case STATE_FAULT_LOCKOUT:  return "FAULT_LOCKOUT";
    case STATE_EMERGENCY_STOP: return "EMERGENCY_STOP";
    default:                   return "FAULT_LOCKOUT";
  }
}

const char* modeToString(OperatingMode m) {
  return (m == MODE_MANUAL) ? "manual" : "auto";
}

void setPumpRelay(bool on) {
  pumpOn = on;
  digitalWrite(PUMP_RELAY_PIN, on ? PUMP_ON_LEVEL : PUMP_OFF_LEVEL);
}

unsigned long getCooldownRemainingSec() {
  if (currentState != STATE_COOLDOWN) {
    return 0;
  }
  unsigned long elapsedMs = millis() - cooldownStartMs;
  unsigned long totalMs   = cooldownSec * 1000UL;
  if (elapsedMs >= totalMs) {
    return 0;
  }
  return (totalMs - elapsedMs + 999UL) / 1000UL;
}

void publishTelemetry();

void enterEmergencyStop(const char* source) {
  setPumpRelay(false);
  estopLatched = true;
  currentState = STATE_EMERGENCY_STOP;
  consecutiveLow = 0;
  strncpy(stopReason, "estop", sizeof(stopReason) - 1);
  stopReason[sizeof(stopReason) - 1] = '\0';

  Serial.print("EMERGENCY_STOP latched (source=");
  Serial.print(source);
  Serial.println(")");
  publishTelemetry();
}

void enterFaultLockout(const char* reason) {
  if (currentState == STATE_EMERGENCY_STOP) {
    setPumpRelay(false);
    return;
  }
  setPumpRelay(false);
  currentState = STATE_FAULT_LOCKOUT;
  consecutiveLow = 0;
  strncpy(stopReason, reason, sizeof(stopReason) - 1);
  stopReason[sizeof(stopReason) - 1] = '\0';

  Serial.print("FAULT_LOCKOUT entered (reason=");
  Serial.print(reason);
  Serial.println(")");
  publishTelemetry();
}

void stopWateringToCooldown(const char* reason) {
  setPumpRelay(false);
  currentState = STATE_COOLDOWN;
  cooldownStartMs = millis();
  consecutiveLow = 0;
  strncpy(stopReason, reason, sizeof(stopReason) - 1);
  stopReason[sizeof(stopReason) - 1] = '\0';

  Serial.print("WATERING -> COOLDOWN (reason=");
  Serial.print(reason);
  Serial.println(")");
  publishTelemetry();
}

bool startWatering(const char* trigger) {
  if (estopLatched || currentState != STATE_IDLE) {
    return false;
  }
  if (!sensorValid) {
    enterFaultLockout("sensor_fault");
    return false;
  }
  if (waterLevelPct < MIN_WATER_LEVEL_PCT) {
    enterFaultLockout("pump_fault");
    return false;
  }

  strncpy(triggerType, trigger, sizeof(triggerType) - 1);
  triggerType[sizeof(triggerType) - 1] = '\0';
  strncpy(stopReason, "none", sizeof(stopReason) - 1);
  stopReason[sizeof(stopReason) - 1] = '\0';

  wateringStartMs = millis();
  consecutiveLow = 0;
  currentState = STATE_WATERING;
  setPumpRelay(true);

  Serial.print("IDLE -> WATERING (trigger=");
  Serial.print(triggerType);
  Serial.println(")");
  publishTelemetry();
  return true;
}

void attemptReset() {
  if (estopStableRaw) {
    Serial.println("RESET rejected: physical E-stop is still active");
    return;
  }
  if (!sensorValid) {
    Serial.println("RESET rejected: soil moisture sensor is invalid");
    return;
  }
  if (waterLevelPct < MIN_WATER_LEVEL_PCT) {
    Serial.println("RESET rejected: water tank level below minimum");
    return;
  }

  if (currentState == STATE_EMERGENCY_STOP || currentState == STATE_FAULT_LOCKOUT) {
    estopLatched = false;
    setPumpRelay(false);
    consecutiveLow = 0;
    lastValidSoilMs = millis();
    currentState = STATE_IDLE;
    strncpy(stopReason, "none", sizeof(stopReason) - 1);
    stopReason[sizeof(stopReason) - 1] = '\0';
    Serial.println("System reset -> IDLE");
    publishTelemetry();
  }
}

// ===========================================================================
// Watchdog Timer Initialization (ESP32 Arduino core v2 & v3 compatible)
// ===========================================================================
void initWatchdog() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && (ESP_ARDUINO_VERSION_MAJOR >= 3)
  esp_task_wdt_config_t wdtConfig = {};
  wdtConfig.timeout_ms     = WDT_TIMEOUT_SEC * 1000UL;
  wdtConfig.idle_core_mask = (1U << portNUM_PROCESSORS) - 1U;
  wdtConfig.trigger_panic  = true;
  if (esp_task_wdt_init(&wdtConfig) == ESP_ERR_INVALID_STATE) {
    esp_task_wdt_reconfigure(&wdtConfig);
  }
#else
  esp_task_wdt_init(WDT_TIMEOUT_SEC, true);
#endif
  esp_task_wdt_add(NULL);
}

// ===========================================================================
// Sensor Reading & Validation
// ===========================================================================
bool readSoilMoisture(float& outPct, int& outRaw) {
  int raw = analogRead(SOIL_MOISTURE_PIN);
  outRaw = raw;

  // Reject rail-shorted or floating/open sensor readings
  if (raw <= SOIL_ADC_FAULT_LOW || raw >= SOIL_ADC_FAULT_HIGH) {
    return false;
  }

  float pct = 100.0f * (float)(SOIL_ADC_DRY - raw) / (float)(SOIL_ADC_DRY - SOIL_ADC_WET);
  if (!isfinite(pct) || pct < 0.0f || pct > 100.0f) {
    return false;
  }

  outPct = roundf(pct * 10.0f) / 10.0f;
  return true;
}

float readWaterLevelPct() {
  int raw = analogRead(WATER_LEVEL_PIN);
  // Floating/unconnected pin protection: if mid-scale or wired probe present, map 0..4095 -> 0..100%.
  float pct = (raw / 4095.0f) * 100.0f;
  if (!isfinite(pct)) {
    return 0.0f;
  }
  if (pct < 0.0f) pct = 0.0f;
  if (pct > 100.0f) pct = 100.0f;
  return roundf(pct * 10.0f) / 10.0f;
}

// ===========================================================================
// Non-blocking Physical E-Stop Debounce
// ===========================================================================
void pollPhysicalEstop() {
  bool rawTripped = (digitalRead(ESTOP_PIN) == ESTOP_TRIPPED_LEVEL);
  if (rawTripped != estopLastRaw) {
    estopDebounceMs = millis();
    estopLastRaw = rawTripped;
  }

  if ((millis() - estopDebounceMs) >= ESTOP_DEBOUNCE_MS) {
    if (rawTripped != estopStableRaw) {
      estopStableRaw = rawTripped;
      if (estopStableRaw) {
        enterEmergencyStop("physical_button");
      }
    }
  }
}

// ===========================================================================
// MQTT Telemetry Publisher
// ===========================================================================
void publishTelemetry() {
  if (!mqtt.connected()) {
    return;
  }

  StaticJsonDocument<512> doc;
  doc["device_id"]          = DEVICE_ID;
  if (sensorValid && isfinite(soilMoisture)) {
    doc["moisture"]         = soilMoisture;
  } else {
    doc["moisture"]         = nullptr;
  }
  if (isfinite(lastTemp)) {
    doc["temperature"]      = roundf(lastTemp * 10.0f) / 10.0f;
  } else {
    doc["temperature"]      = nullptr;
  }
  if (isfinite(lastHum)) {
    doc["humidity"]         = roundf(lastHum);
  } else {
    doc["humidity"]         = nullptr;
  }
  doc["avg_temp"]           = roundf(avgTemp * 10.0f) / 10.0f;
  doc["avg_hum"]            = roundf(avgHum);
  doc["water_level"]        = waterLevelPct;
  doc["state"]              = stateToString(currentState);
  doc["mode"]               = modeToString(currentMode);
  doc["relay_state"]        = pumpOn ? 1 : 0;
  doc["trigger_type"]       = triggerType;
  doc["stop_reason"]        = stopReason;
  doc["cooldown_remaining"] = getCooldownRemainingSec();
  doc["estop_latched"]      = estopLatched;
  doc["sensor_valid"]       = sensorValid;
  doc["threshold_low"]      = thresholdLow;
  doc["threshold_high"]     = thresholdHigh;
  doc["max_duration"]       = maxDurationSec;
  doc["cooldown_duration"]  = cooldownSec;
  doc["thr_temp"]           = thrTemp;
  doc["thr_hum"]            = thrHum;
  doc["alert"]              = (currentState == STATE_EMERGENCY_STOP || currentState == STATE_FAULT_LOCKOUT);
  doc["wifi_rssi"]          = (WiFi.status() == WL_CONNECTED) ? WiFi.RSSI() : 0;
  doc["uptime"]             = millis() / 1000UL;
  doc["free_heap"]          = ESP.getFreeHeap() / 1024;

  char payload[512];
  size_t len = serializeJson(doc, payload, sizeof(payload));
  if (len == 0 || len >= sizeof(payload)) {
    Serial.println("Telemetry JSON serialization exceeded buffer");
    return;
  }

  mqtt.publish(TOPIC_DATA, payload);
  Serial.print("Published: ");
  Serial.println(payload);
}

// ===========================================================================
// Bounded, Null-Terminated MQTT Command Callback
// ===========================================================================
void mqttCallback(char* topic, byte* payload, unsigned int length) {
  if (topic == nullptr || payload == nullptr || length == 0) {
    return;
  }

  const unsigned int maxLen = 511;
  if (length > maxLen) {
    Serial.println("MQTT payload rejected (exceeded 511 bytes)");
    return;
  }

  char message[maxLen + 1];
  memcpy(message, payload, length);
  message[length] = '\0';

  Serial.print("MQTT [");
  Serial.print(topic);
  Serial.print("]: ");
  Serial.println(message);

  if (strcmp(topic, TOPIC_CONTROL) != 0) {
    return;
  }

  StaticJsonDocument<512> doc;
  DeserializationError err = deserializeJson(doc, message);
  if (err) {
    Serial.print("Failed to parse control JSON: ");
    Serial.println(err.c_str());
    return;
  }

  const char* command = doc["command"] | "";
  if (command[0] == '\0') {
    Serial.println("Missing control command field");
    return;
  }

  // --- Safety-critical commands (always evaluated first) ---
  if (strcmp(command, "estop") == 0) {
    enterEmergencyStop("remote_mqtt");
    return;
  }

  if (strcmp(command, "reset") == 0) {
    attemptReset();
    return;
  }

  // --- Operating mode ---
  if (strcmp(command, "mode") == 0) {
    const char* nextMode = doc["value"] | "";
    if (strcmp(nextMode, "auto") == 0 || strcmp(nextMode, "manual") == 0) {
      OperatingMode target = (strcmp(nextMode, "manual") == 0) ? MODE_MANUAL : MODE_AUTO;
      if (target != currentMode) {
        if (currentState == STATE_WATERING) {
          stopWateringToCooldown("manual_stop");
        }
        currentMode = target;
        consecutiveLow = 0;
        Serial.print("Mode changed -> ");
        Serial.println(modeToString(currentMode));
        publishTelemetry();
      }
    } else {
      Serial.println("Invalid mode value (expected 'auto' or 'manual')");
    }
    return;
  }

  // --- Manual pump control ---
  if (strcmp(command, "manual_pump") == 0) {
    if (!doc["value"].is<bool>()) {
      Serial.println("Invalid manual_pump value (expected boolean)");
      return;
    }
    bool wantOn = doc["value"].as<bool>();

    if (!wantOn) {
      if (currentState == STATE_WATERING) {
        stopWateringToCooldown("manual_stop");
      } else {
        setPumpRelay(false);
      }
      return;
    }

    // Defensive edge-level interlocks for manual start
    if (currentMode != MODE_MANUAL) {
      Serial.println("Manual pump start rejected: not in MANUAL mode");
      return;
    }
    if (estopLatched || currentState == STATE_EMERGENCY_STOP) {
      Serial.println("Manual pump start rejected: EMERGENCY_STOP latched");
      return;
    }
    if (currentState == STATE_FAULT_LOCKOUT) {
      Serial.println("Manual pump start rejected: FAULT_LOCKOUT active");
      return;
    }
    if (currentState == STATE_COOLDOWN) {
      Serial.println("Manual pump start rejected: COOLDOWN active");
      return;
    }
    startWatering("manual");
    return;
  }

  // --- Threshold & timing configuration ---
  if (strcmp(command, "thresholds") == 0) {
    float nextLow = thresholdLow;
    float nextHigh = thresholdHigh;
    unsigned long nextMax = maxDurationSec;
    unsigned long nextCool = cooldownSec;

    if (doc["low"].is<float>() || doc["low"].is<int>()) {
      nextLow = doc["low"].as<float>();
    }
    if (doc["high"].is<float>() || doc["high"].is<int>()) {
      nextHigh = doc["high"].as<float>();
    }
    if (doc["max_duration"].is<int>() || doc["max_duration"].is<unsigned int>() || doc["max_duration"].is<long>()) {
      long v = doc["max_duration"].as<long>();
      if (v >= 1 && v <= 600) nextMax = (unsigned long)v;
    }
    if (doc["cooldown"].is<int>() || doc["cooldown"].is<unsigned int>() || doc["cooldown"].is<long>()) {
      long v = doc["cooldown"].as<long>();
      if (v >= 0 && v <= 3600) nextCool = (unsigned long)v;
    }

    if (isfinite(nextLow) && isfinite(nextHigh) &&
        nextLow >= 0.0f && nextHigh <= 100.0f && nextLow < nextHigh) {
      thresholdLow   = nextLow;
      thresholdHigh  = nextHigh;
      maxDurationSec = nextMax;
      cooldownSec    = nextCool;
      consecutiveLow = 0;
      Serial.println("Updated irrigation configuration");
      publishTelemetry();
    } else {
      Serial.println("Rejected invalid threshold range (require 0 <= low < high <= 100)");
    }
    return;
  }

  // --- Legacy / secondary indicator controls ---
  if (strcmp(command, "buzzer") == 0) {
    if (doc["value"].is<bool>()) {
      buzzerManual = true;
      buzzerState  = doc["value"].as<bool>();
      digitalWrite(BUZZER, buzzerState ? HIGH : LOW);
    }
  } else if (strcmp(command, "buzzer_auto") == 0) {
    buzzerManual = false;
  } else if (strcmp(command, "led") == 0) {
    ledManual     = true;
    ledRedState   = doc["red"] | false;
    ledGreenState = doc["green"] | false;
    digitalWrite(LED_RED,   ledRedState ? HIGH : LOW);
    digitalWrite(LED_GREEN, ledGreenState ? HIGH : LOW);
  } else if (strcmp(command, "led_auto") == 0) {
    ledManual = false;
  } else if (strcmp(command, "threshold_temp") == 0) {
    if (doc["value"].is<float>() || doc["value"].is<int>()) {
      float v = doc["value"].as<float>();
      if (isfinite(v) && v >= -10.0f && v <= 80.0f) thrTemp = v;
    }
  } else if (strcmp(command, "threshold_hum") == 0) {
    if (doc["value"].is<float>() || doc["value"].is<int>()) {
      float v = doc["value"].as<float>();
      if (isfinite(v) && v >= 0.0f && v <= 100.0f) thrHum = v;
    }
  } else if (strcmp(command, "lcd_message") == 0 || strcmp(command, "lcd") == 0) {
    const char* text = doc["value"] | "";
    if (text[0] != '\0') {
      strncpy(lcdMsgText, text, 16);
      lcdMsgText[16] = '\0';
      lcdMsgActive = true;
      lcdMsgUntil  = millis() + LCD_MSG_DURATION_MS;
      lcd.clear();
      lcd.setCursor(0, 0);
      lcd.print("Dashboard Msg:");
      lcd.setCursor(0, 1);
      lcd.print(lcdMsgText);
    }
  } else if (strcmp(command, "lcd_clear") == 0) {
    lcdMsgActive = false;
    lcdMsgText[0] = '\0';
    lcd.clear();
  } else {
    Serial.print("Unknown control command: ");
    Serial.println(command);
  }
}

// ===========================================================================
// Non-blocking Wi-Fi & MQTT Management
// ===========================================================================
void maintainConnectivity() {
  if (WIFI_SSID[0] == '\0') {
    return;
  }

  unsigned long now = millis();
  if (WiFi.status() != WL_CONNECTED) {
    if (now - lastWifiRetryMs >= WIFI_RETRY_MS) {
      lastWifiRetryMs = now;
      Serial.println("Attempting Wi-Fi reconnect...");
      WiFi.disconnect();
      WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    }
    return;
  }

  if (MQTT_BROKER[0] == '\0') {
    return;
  }

  if (!mqtt.connected()) {
    if (now - lastMqttRetryMs >= MQTT_RETRY_MS) {
      lastMqttRetryMs = now;
      Serial.print("Connecting to MQTT...");
      if (mqtt.connect(MQTT_CLIENT)) {
        Serial.println("connected");
        mqtt.subscribe(TOPIC_CONTROL);
        publishTelemetry();
      } else {
        Serial.print("failed, rc=");
        Serial.println(mqtt.state());
      }
    }
  } else {
    mqtt.loop();
  }
}

// ===========================================================================
// Indicators & LCD Update
// ===========================================================================
void updateIndicators() {
  bool isFault = (currentState == STATE_EMERGENCY_STOP || currentState == STATE_FAULT_LOCKOUT);
  bool isWatering = (currentState == STATE_WATERING);

  if (!ledManual) {
    digitalWrite(LED_RED,   isFault ? HIGH : LOW);
    digitalWrite(LED_GREEN, (!isFault && (currentState == STATE_IDLE || isWatering)) ? HIGH : LOW);
  }
  if (!buzzerManual) {
    digitalWrite(BUZZER, isFault ? HIGH : LOW);
  }
}

void updateLcd(int buttonState) {
  if (lcdMsgActive && (long)(millis() - lcdMsgUntil) >= 0) {
    lcdMsgActive = false;
    lcdMsgText[0] = '\0';
  }
  if (lcdMsgActive) {
    return;
  }

  if (buttonState == LOW) {
    lcd.setCursor(0, 0);
    lcd.print("M:");
    if (sensorValid) lcd.print(soilMoisture, 0); else lcd.print("--");
    lcd.print("% T:");
    if (isfinite(avgTemp)) lcd.print(avgTemp, 1); else lcd.print("--");
    lcd.print("C  ");
    lcd.setCursor(0, 1);
    lcd.print("H:");
    if (isfinite(avgHum)) lcd.print(avgHum, 0); else lcd.print("--");
    lcd.print("% W:");
    lcd.print(waterLevelPct, 0);
    lcd.print("%    ");
    return;
  }

  lcd.setCursor(0, 0);
  lcd.print(stateToString(currentState));
  lcd.print("                ");

  lcd.setCursor(0, 1);
  if (currentState == STATE_COOLDOWN) {
    lcd.print("CD:");
    lcd.print(getCooldownRemainingSec());
    lcd.print("s P:");
    lcd.print(pumpOn ? "ON " : "OFF");
    lcd.print("      ");
  } else if (currentState == STATE_EMERGENCY_STOP) {
    lcd.print("ESTOP! Reset Req");
  } else if (currentState == STATE_FAULT_LOCKOUT) {
    lcd.print("FAULT:");
    lcd.print(stopReason);
    lcd.print("      ");
  } else {
    lcd.print("M:");
    if (sensorValid) lcd.print(soilMoisture, 1); else lcd.print("ERR");
    lcd.print("% P:");
    lcd.print(pumpOn ? "ON " : "OFF");
    lcd.print("   ");
  }
}

// ===========================================================================
// Deterministic State Machine Tick (non-blocking)
// ===========================================================================
void runStateMachineTick() {
  unsigned long now = millis();

  // Safety layer 1: enforce hard max watering duration locally even without Wi-Fi/MQTT
  if (currentState == STATE_WATERING) {
    if ((now - wateringStartMs) >= (maxDurationSec * 1000UL)) {
      stopWateringToCooldown("max_duration");
      return;
    }
    // Dry-run interlock: stop pump immediately if tank runs dry
    if (waterLevelPct < MIN_WATER_LEVEL_PCT) {
      enterFaultLockout("pump_fault");
      return;
    }
    // Auto stop when upper moisture threshold is satisfied
    if (currentMode == MODE_AUTO && sensorValid && soilMoisture >= thresholdHigh) {
      stopWateringToCooldown("threshold_met");
      return;
    }
  }

  // Safety layer 2: sensor timeout lockout (>10s without valid soil reading)
  if (currentState != STATE_EMERGENCY_STOP && currentState != STATE_FAULT_LOCKOUT) {
    if ((now - lastValidSoilMs) > SENSOR_TIMEOUT_MS) {
      enterFaultLockout("sensor_fault");
      return;
    }
  }

  // Cooldown expiry
  if (currentState == STATE_COOLDOWN) {
    if ((now - cooldownStartMs) >= (cooldownSec * 1000UL)) {
      currentState = STATE_IDLE;
      consecutiveLow = 0;
      Serial.println("COOLDOWN -> IDLE");
      publishTelemetry();
    }
  }

  // Auto-watering trigger (requires 3 consecutive valid readings below thresholdLow)
  if (currentState == STATE_IDLE && currentMode == MODE_AUTO) {
    if (consecutiveLow >= REQUIRED_LOW_READINGS && sensorValid) {
      startWatering("auto");
    }
  }
}

// ===========================================================================
// Arduino Setup & Main Loop
// ===========================================================================
void setup() {
  Serial.begin(115200);

  // CRITICAL BOOT FAIL-SAFE: force pump relay OFF before anything else
  pinMode(PUMP_RELAY_PIN, OUTPUT);
  setPumpRelay(false);

  pinMode(LED_GREEN,  OUTPUT);
  pinMode(LED_RED,    OUTPUT);
  pinMode(BUZZER,     OUTPUT);
  pinMode(BUTTON_PIN, INPUT_PULLUP);
  pinMode(ESTOP_PIN,  INPUT_PULLUP);

  digitalWrite(LED_GREEN, HIGH);
  digitalWrite(LED_RED,   LOW);
  digitalWrite(BUZZER,    LOW);

  analogReadResolution(12);
  dht.begin();
  Wire.begin(I2C_SDA, I2C_SCL);
  lcd.init();
  lcd.backlight();
  lcd.clear();
  lcd.setCursor(0, 0); lcd.print("AgriEdge v2 Init");
  lcd.setCursor(0, 1); lcd.print("Pump Forced OFF ");

  currentState    = STATE_IDLE;
  lastValidSoilMs = millis();
  estopLastRaw    = (digitalRead(ESTOP_PIN) == ESTOP_TRIPPED_LEVEL);
  estopStableRaw  = estopLastRaw;
  if (estopStableRaw) {
    enterEmergencyStop("boot_estop_active");
  }

  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
  mqtt.setBufferSize(512);

  if (WIFI_SSID[0] != '\0') {
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    lastWifiRetryMs = millis();
  }

  initWatchdog();
  Serial.println("AgriEdge v2 booted safely (pump=OFF, state=" + String(stateToString(currentState)) + ")");
}

void loop() {
  // Feed hardware task watchdog on every iteration
  esp_task_wdt_reset();

  // 1. Always poll debounced physical E-stop first
  pollPhysicalEstop();

  // 2. Maintain Wi-Fi & MQTT without blocking
  maintainConnectivity();

  // 3. Enforce deterministic safety & state machine transitions continuously
  runStateMachineTick();

  unsigned long now = millis();
  int buttonState = digitalRead(BUTTON_PIN);

  // 4. Periodic sensor sampling & MQTT telemetry
  if ((now - lastSensorMs) >= SENSOR_INTERVAL_MS) {
    lastSensorMs = now;

    // Read & validate soil moisture sensor
    float nextMoisture = NAN;
    int rawSoil = -1;
    if (readSoilMoisture(nextMoisture, rawSoil)) {
      sensorValid     = true;
      soilMoisture    = nextMoisture;
      lastValidSoilMs = now;

      // Track stuck sensor value during active watering (diagnostic log)
      if (rawSoil == lastRawSoil) {
        identicalSoilCnt++;
      } else {
        lastRawSoil = rawSoil;
        identicalSoilCnt = 0;
      }
      if (currentState == STATE_WATERING && identicalSoilCnt >= 15) {
        Serial.println("WARN: Soil sensor reading unchanged for 30s during watering");
      }

      // Debounce auto-watering trigger (3 consecutive valid readings < thresholdLow)
      if (soilMoisture < thresholdLow) {
        if (consecutiveLow < REQUIRED_LOW_READINGS) {
          consecutiveLow++;
        }
      } else {
        consecutiveLow = 0;
      }
    } else {
      sensorValid    = false;
      soilMoisture   = NAN;
      consecutiveLow = 0;
      Serial.print("WARN: Invalid soil moisture ADC raw=");
      Serial.println(rawSoil);
    }

    // Read tank water level for dry-run interlock
    waterLevelPct = readWaterLevelPct();

    // Optional DHT22 environmental telemetry
    float h = dht.readHumidity();
    float t = dht.readTemperature();
    if (!isnan(h) && !isnan(t)) {
      lastTemp = t;
      lastHum  = h;
      tempSum += t;
      humSum  += h;
      envReadings++;
      if (!avgReady) {
        avgTemp = t;
        avgHum  = h;
      }
      if (envReadings >= 10) {
        avgTemp     = tempSum / envReadings;
        avgHum      = humSum / envReadings;
        tempSum     = 0.0f;
        humSum      = 0.0f;
        envReadings = 0;
        avgReady    = true;
      }
    }

    // Re-evaluate state machine immediately with fresh readings
    runStateMachineTick();

    // Publish full telemetry snapshot
    publishTelemetry();
  }

  // 5. Refresh local indicators & LCD without blocking
  updateIndicators();
  if ((now - lastLcdRefreshMs) >= 250UL) {
    lastLcdRefreshMs = now;
    updateLcd(buttonState);
  }
}
