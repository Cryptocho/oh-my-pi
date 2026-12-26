cmake_minimum_required(VERSION 3.24)

project(omp-desktop LANGUAGES CXX)

find_package(Qt6 6.12 REQUIRED COMPONENTS
	Quick
	QuickControls2
	QuickDialogs2
	QuickLayouts
	QuickShapes
	Multimedia
	Widgets
)

qt_standard_project_setup(REQUIRES 6.12)

qt_add_executable(omp-desktop
	main.cpp
)

qt_add_qml_module(omp-desktop
	URI OmpDesktop
	VERSION 1.0
	QML_FILES
		Main.qml
		BootScene.qml
		ChatPane.qml
		QuestionPane.qml
		MessageRow.qml
		DeskButton.qml
		Glyph.qml
		FilesPane.qml
		Dragon.qml
		RoundDragon.qml
		WhiteDragonPet.qml
		UsagePage.qml
		StatisticsPage.qml
		ReportSection.qml
		ReportMetricCard.qml
		ReportTrendChart.qml
		StatusBar.qml
		InstancesPage.qml
		SettingsPage.qml
		RemoteChatPane.qml
		NerdIcon.qml
		RemoteAskForm.qml
		ComposerScene.qml
	SOURCES
		tray-controller.h
		tray-controller.cpp
		remote-client.h
		remote-client.cpp
		workspace.h
		workspace.cpp
		file-browser.h
		file-browser.cpp
)

qt_add_resources(omp-desktop desktop_assets
	PREFIX "/desktop-assets"
	BASE "${CMAKE_CURRENT_SOURCE_DIR}/assets"
	FILES
		"${CMAKE_CURRENT_SOURCE_DIR}/assets/boot/intro.mp4"
		"${CMAKE_CURRENT_SOURCE_DIR}/assets/boot/loop.mp4"
		"${CMAKE_CURRENT_SOURCE_DIR}/assets/sunroom/spritesheet-extended.png"
		"${CMAKE_CURRENT_SOURCE_DIR}/assets/white-dragon/sit.png"
		"${CMAKE_CURRENT_SOURCE_DIR}/assets/white-dragon/sleep.png"
		"${CMAKE_CURRENT_SOURCE_DIR}/assets/white-dragon/work.png"
)

qt_add_resources(omp-desktop desktop_status_font
	PREFIX "/qt/qml/OmpDesktop"
	BASE "${CMAKE_CURRENT_SOURCE_DIR}/../mobile/assets/fonts"
	FILES
		"${CMAKE_CURRENT_SOURCE_DIR}/../mobile/assets/fonts/OmpTitle.ttf"
		"${CMAKE_CURRENT_SOURCE_DIR}/../mobile/assets/fonts/OmpTitle-LICENSE.txt"
		"${CMAKE_CURRENT_SOURCE_DIR}/../mobile/assets/fonts/OmpSymbols-LICENSE.txt"
)

target_link_libraries(omp-desktop
	PRIVATE
		Qt6::Quick
		Qt6::QuickControls2
		Qt6::QuickDialogs2
		Qt6::QuickLayouts
		Qt6::QuickShapes
		Qt6::Multimedia
		Qt6::Widgets
)
