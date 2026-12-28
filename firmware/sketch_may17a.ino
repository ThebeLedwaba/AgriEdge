#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <DHT.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>

// --- Pin Definitions ---
#define I2C_SDA     21
#define I2C_SCL     22
#define DHTPIN      4
#define DHTTYPE     DHT22
#define LED_GREEN   5
#define LED_RED     2
#define BUZZER      23
#define BUTTON_PIN  18

const char* TOPIC_DATA    = "greenhouse/data";
const char* TOPIC_CONTROL = "greenhouse/control";

// --- WiFi & MQTT Config ---
const char* WIFI_SSID     = "";
const char* WIFI_PASSWORD = "";
const char* MQTT_BROKER   = "";
const int   MQTT_PORT     = 1883;
const char* MQTT_TOPIC    = "greenhouse/data";
const char* MQTT_CLIENT   = "ESP32_Greenhouse";

// --- Objects ---
LiquidCrystal_I2C lcd(0x27, 16, 2);
DHT dht(DHTPIN, DHTTYPE);
WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);

// --- Averaging Variables ---
float tempSum = 0, humSum = 0;
float avgTemp = 0, avgHum = 0;
int   readings = 0;
bool  avgReady = false;

// --- Runtime Threshold & Control State ---
float thrTemp = 30.0;
float thrHum  = 40.0;
bool  buzzerManual  = false;
bool  buzzerState   = false;
bool  ledManual     = false;
bool  ledRedState   = false;
bool  ledGreenState = false;
bool  lcdMsgActive  = false;
unsigned long lcdMsgUntil = 0;
char  lcdMsgText[17] = "";

unsigned long lastRead = 0;

// --- WiFi Connection ---
void connectWiFi() {
  Serial.print("Connecting to WiFi");
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 20) {
    delay(500);
    Serial.print(".");
    attempts++;
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\nWiFi connected — IP: " + WiFi.localIP().toString());
  } else {
    Serial.println("\nWiFi failed — running offline");
  }
}

// Forward declaration
void mqttCallback(char* topic, byte* payload, unsigned int length);

// --- MQTT Callback ---
void mqttCallback(char* topic, byte* payload, unsigned int length) {
  if (topic == nullptr || payload == nullptr || length == 0) {
    return;
  }

  // Copy payload into a bounded, null-terminated buffer
  const unsigned int maxLen = 255;
  unsigned int copyLen = (length < maxLen) ? length : maxLen;
  char message[maxLen + 1];
  memcpy(message, payload, copyLen);
  message[copyLen] = '\0';

  Serial.print("MQTT [");
  Serial.print(topic);
  Serial.print("]: ");
  Serial.println(message);

  if (length > maxLen) {
    Serial.println("MQTT payload truncated (exceeded 255 bytes)");
    return;
  }

  if (strcmp(topic, TOPIC_CONTROL) != 0) {
    return;
  }

  StaticJsonDocument<256> doc;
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
      float nextTemp = doc["value"].as<float>();
      if (isfinite(nextTemp) && nextTemp >= -10.0f && nextTemp <= 80.0f) {
        thrTemp = nextTemp;
      } else {
        Serial.println("threshold_temp out of range (-10 to 80 C)");
      }
    }
  } else if (strcmp(command, "threshold_hum") == 0) {
    if (doc["value"].is<float>() || doc["value"].is<int>()) {
      float nextHum = doc["value"].as<float>();
      if (isfinite(nextHum) && nextHum >= 0.0f && nextHum <= 100.0f) {
        thrHum = nextHum;
      } else {
        Serial.println("threshold_hum out of range (0 to 100%)");
      }
    }
  } else if (strcmp(command, "lcd_message") == 0 || strcmp(command, "lcd") == 0) {
    const char* text = doc["value"] | "";
    if (text[0] != '\0') {
      strncpy(lcdMsgText, text, 16);
      lcdMsgText[16] = '\0';
      lcdMsgActive = true;
      lcdMsgUntil  = millis() + 5000UL;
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

// --- MQTT Connection ---
void connectMQTT() {
  int attempts = 0;
  while (!mqtt.connected() && attempts < 5) {
    Serial.print("Connecting to MQTT...");
    if (mqtt.connect(MQTT_CLIENT)) {
      Serial.println("connected");
      mqtt.subscribe(TOPIC_CONTROL);
    } else {
      Serial.print("failed, rc=");
      Serial.print(mqtt.state());
      Serial.println(" — retrying in 3s");
      delay(3000);
      attempts++;
    }
  }
}

void setup() {
  Serial.begin(115200);

  pinMode(LED_GREEN,  OUTPUT);
  pinMode(LED_RED,    OUTPUT);
  pinMode(BUZZER,     OUTPUT);
  pinMode(BUTTON_PIN, INPUT_PULLUP);

  digitalWrite(LED_GREEN, HIGH);
  digitalWrite(LED_RED,   LOW);
  digitalWrite(BUZZER,    LOW);

  dht.begin();
  Wire.begin(I2C_SDA, I2C_SCL);
  lcd.init();
  lcd.backlight();
  lcd.clear();

  lcd.setCursor(0, 0); lcd.print("Greenhouse Ready");
  lcd.setCursor(0, 1); lcd.print("Connecting WiFi.");
  
  connectWiFi();

  if (WiFi.status() == WL_CONNECTED) {
    mqtt.setServer(MQTT_BROKER, MQTT_PORT);
    mqtt.setCallback(mqttCallback);
    connectMQTT();
  }

  lcd.clear();
  lcd.setCursor(0, 0); lcd.print("Greenhouse Ready");
  lcd.setCursor(0, 1); lcd.print("Hold Btn for Avg");
  delay(2000);
  lcd.clear();
}

void loop() {
  // Keep MQTT alive
  if (WiFi.status() == WL_CONNECTED) {
    if (!mqtt.connected()) connectMQTT();
    mqtt.loop();
  }

  int buttonState = digitalRead(BUTTON_PIN);

  // Button: update LCD immediately on press
  if (buttonState == LOW) {
    lcd.setCursor(0, 0); lcd.print("--- AVERAGES ---");
    lcd.setCursor(0, 1);
    lcd.print("T:"); lcd.print(avgTemp, 1);
    lcd.print("C H:"); lcd.print(avgHum, 0); lcd.print("%   ");
  }

  // Sensor: every 2 seconds
  if (millis() - lastRead >= 2000) {
    lastRead = millis();

    float h = dht.readHumidity();
    float t = dht.readTemperature();

    if (!isnan(h) && !isnan(t)) {
      tempSum += t;
      humSum  += h;
      readings++;

      if (!avgReady) {
        avgTemp = t;
        avgHum  = h;
      }

      if (readings >= 10) {
        avgTemp  = tempSum / readings;
        avgHum   = humSum  / readings;
        tempSum  = 0;
        humSum   = 0;
        readings = 0;
        avgReady = true;
      }

      bool alert = (t > thrTemp || h < thrHum);
      if (ledManual) {
        digitalWrite(LED_RED,   ledRedState ? HIGH : LOW);
        digitalWrite(LED_GREEN, ledGreenState ? HIGH : LOW);
      } else {
        digitalWrite(LED_RED,   alert ? HIGH : LOW);
        digitalWrite(LED_GREEN, alert ? LOW  : HIGH);
      }
      if (buzzerManual) {
        digitalWrite(BUZZER, buzzerState ? HIGH : LOW);
      } else {
        digitalWrite(BUZZER, alert ? HIGH : LOW);
      }

      // Publish to MQTT
      if (mqtt.connected()) {
        StaticJsonDocument<384> doc;
        doc["temperature"]   = round(t * 10) / 10.0;
        doc["humidity"]      = round(h);
        doc["avg_temp"]      = round(avgTemp * 10) / 10.0;
        doc["avg_hum"]       = round(avgHum);
        doc["alert"]         = alert;
        doc["button"]        = (buttonState == LOW) ? 1 : 0;
        doc["thr_temp"]      = thrTemp;
        doc["thr_hum"]       = thrHum;
        doc["buzzer_manual"] = buzzerManual;
        doc["led_manual"]    = ledManual;
        doc["wifi_rssi"]     = WiFi.RSSI();
        doc["uptime"]        = millis() / 1000UL;
        doc["free_heap"]     = ESP.getFreeHeap() / 1024;

        char payload[384];
        serializeJson(doc, payload, sizeof(payload));
        mqtt.publish(MQTT_TOPIC, payload);
        Serial.print("Published: "); Serial.println(payload);
      }

      // Expire temporary dashboard LCD message after 5 seconds
      if (lcdMsgActive && (long)(millis() - lcdMsgUntil) >= 0) {
        lcdMsgActive = false;
        lcdMsgText[0] = '\0';
      }

      // Only update live display if button not held and no temporary message is active
      if (buttonState == HIGH && !lcdMsgActive) {
        lcd.setCursor(0, 0);
        lcd.print("Now:"); lcd.print(t, 1); lcd.print("C "); lcd.print(h, 0); lcd.print("%  ");
        lcd.setCursor(0, 1);
        lcd.print(alert ? "SYSTEM ALERT!!  " : "Env: Stable     ");
      }

      Serial.print("T:"); Serial.print(t, 1);
      Serial.print(" H:"); Serial.print(h, 0);
      Serial.print(" Alert:"); Serial.print(alert);
      Serial.print(" Btn:"); Serial.println(buttonState == LOW ? "PRESSED" : "IDLE");

    } else {
      lcd.setCursor(0, 0); lcd.print("Sensor Error!   ");
      lcd.setCursor(0, 1); lcd.print("Check DHT22     ");
    }
  }
}