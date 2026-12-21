package com.kura.remote

import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import com.kura.remote.ui.DetailScreen
import com.kura.remote.ui.KuraColors
import com.kura.remote.ui.KuraRoot
import com.kura.remote.ui.KuraTheme
import com.kura.remote.ui.SettingsScreen

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 深色应用: 状态栏/导航栏透明但用浅色图标, 内容自绘并自己避让 insets。
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        val appState = (application as KuraApp).state
        setContent {
            KuraTheme {
                KuraRoot(appState)
            }
        }
    }
}
