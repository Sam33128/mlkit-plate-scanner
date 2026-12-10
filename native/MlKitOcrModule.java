package com.sam123yam.mlkitplatescanner;

import android.net.Uri;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import java.io.File;

public class MlKitOcrModule extends ReactContextBaseJavaModule {
    private TextRecognizer recognizer;

    public MlKitOcrModule(ReactApplicationContext reactContext) {
        super(reactContext);
    }

    @Override
    public String getName() {
        return "MlKitOcrModule";
    }

    private synchronized TextRecognizer getRecognizer() {
        if (recognizer == null) {
            recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
        }
        return recognizer;
    }

    @ReactMethod
    public void recognizeText(String imageUri, Promise promise) {
        try {
            Uri uri;
            if (imageUri.startsWith("content://") || imageUri.startsWith("file://")) {
                uri = Uri.parse(imageUri);
            } else {
                uri = Uri.fromFile(new File(imageUri));
            }

            InputImage image = InputImage.fromFilePath(getReactApplicationContext(), uri);
            getRecognizer()
                .process(image)
                .addOnSuccessListener(result -> {
                    WritableMap payload = Arguments.createMap();
                    payload.putString("fullText", result.getText());

                    WritableArray linesArray = Arguments.createArray();
                    for (Text.TextBlock block : result.getTextBlocks()) {
                        for (Text.Line line : block.getLines()) {
                            WritableMap lineMap = Arguments.createMap();
                            lineMap.putString("text", line.getText());
                            if (line.getBoundingBox() != null) {
                                lineMap.putInt("top", line.getBoundingBox().top);
                                lineMap.putInt("left", line.getBoundingBox().left);
                            }
                            linesArray.pushMap(lineMap);
                        }
                    }
                    payload.putArray("lines", linesArray);
                    promise.resolve(payload);
                })
                .addOnFailureListener(e ->
                    promise.reject("MLKIT_OCR_ERROR", e.getMessage(), e)
                );
        } catch (Exception e) {
            promise.reject("MLKIT_INPUT_ERROR", e.getMessage(), e);
        }
    }
}