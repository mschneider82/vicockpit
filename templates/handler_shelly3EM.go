package main

import (
	"fmt"
	"log"
	"net/http"
	"io"
	"time"
	"encoding/json"
)




type shelly3emStatusData struct {  // Shelly 3EM Gen1 json struct when asked for "status"

//"wifi_sta":{"connected":true,"ssid":"the_AP","ip":"192.168.178.11","rssi":-54},
Wifi_Status struct {
	Connected bool	`json:"connected"`
	Ssid	string	`json:"ssid"`
	IP		string	`json:"ip"`
	Rssi 	int		`json:"rssi"`
}
//"cloud":{"enabled":false,"connected":false},
Cloud struct {
	Enabled		bool	`json:"enabled"`
	Connected	bool	`json:"connected"`
}
//"mqtt":{"connected":false},
Mqtt struct {
	Connected	bool	`json:"connected"`
}
//"time":"17:08","unixtime":1769270882,
TheTime 	string	`json:"time"`
UnixTime	uint	`json:"unixtime"`
//"serial":1,
Serial		int	`json:"serial"`
//"has_update":false,"mac":"C8C9A33E5D39","cfg_changed_cnt":0,
Has_Update	bool	`json:"has_update"`
Mac			string	`json:"mac"`
Cfg_Changed_Cnt	int	`json:"cfg_changed_cnt"`
//"actions_stats":{"skipped":0},
Action_Status struct{
	Skipped		int	`json:"skipped"`
}
//"relays":[{"ison":false,"has_timer":false,"timer_started":0,"timer_duration":0,"timer_remaining":0,"overpower":false,"is_valid":true,"source":"input"}],
Relays [] struct {
	Ison			bool	`json:"ison"`
	Has_Timer		bool	`json:"has_timer"`
	Timer_Started	int		`json:"timer_started"`
	Timer_Duration	int		`json:"timer_duration"`
	Timer_Remain	int		`json:"timer_remaining"`
	OverPower		bool	`json:"overpower"`
	IsValid			bool	`json:"is_valid"`
	Source			string	`json:"source"`
}
//"emeters":[	{"power":271.23,"pf":0.91,"current":1.36,"voltage":220.51,"is_valid":true,"total":1291791.7,"total_returned":99.7},{},{} ],
	Meters []struct {
		Power          	float64	`json:"power"`
		Faktor			float64	`json:"pf"`
		Current        	float64	`json:"current"`
		Voltage        	float64	`json:"voltage"`
		IsValid			bool	`json:"is_valid"`
		Total       	float64	`json:"total"`
		Total_Returned 	float64	`json:"total_returned"`
	}
//"total_power":891.15,
TotalPower          float64		`json:"total_power"`
//"emeter_n":{"current":0.00,"ixsum":0.37,"mismatch":false,"is_valid":false},
	EMeter_N struct {
		Current 	float64	`json:"current"`
		Ixsum       float64	`json:"ixsum"`
		MisMatch	bool	`json:"mismatch"`
		IsValid		bool	`json:"is_valid"`
	}
//"fs_mounted":true,
FS	bool		`json:"fs_mounted"`
//"v_data":1,
V_Data int		`json:"v_data"`
//"ct_calst":0,
Ct_Calst	int	`json:"ct_calst"`
//"update":{"status":"idle","has_update":false,"new_version":"20230913-114244/v1.14.0-gcb84623","old_version":"20230913-114244/v1.14.0-gcb84623","beta_version":"20231107-165007/v1.14.1-rc1-g0617c15"},
Update struct {
 Status		string	`json:"status"`
 Has_Update	bool	`json:"has_update"`
 New_Version	string	`json:"new_version"`
 Old_Version	string	`json:"old_version`
 Beta			string	`json:"beta_version"`
}
//"ram_total":49920,"ram_free":32064,"fs_size":233681,"fs_free":154114,"uptime":3070570
Ram		int	`json:"ram_total"`
RamFree	int	`json:"ram_free"`
Fs_Size	int	`json:"fs_size"`
Fs_Free	int	`json:"fs_free"`
UpTime	int	`json:"uptime"`
}  // end type shelly3emStatusData


 


// fetchFeaturesFromShelly fetches status data from a Shelly 3EM
func fetchTotalPowerFromShelly (theIp string) ( float64, error){
	
	WP_Pwr, err := requestTotalPowerFromShelly(theIp)

	if (err != nil){
		log.Printf("Retry fetching data from shelly\n", err)
		time.Sleep(2 * time.Second)
		WP_Pwr, err = requestTotalPowerFromShelly(theIp)
	}
	if (err != nil){
		log.Printf("Error fetching data from shelly\n", err)
		return  WP_Pwr, err
	}
	log.Printf(" Shelly  Power:  %v",WP_Pwr)

	return  WP_Pwr, err
}

// fetchFeaturesFromShelly fetches status data from a Shelly 3EM
func requestTotalPowerFromShelly (ip string) ( float64, error){
	// API URL 
	
	url :=  fmt.Sprintf("http://%s/%s",ip,"status")

	log.Printf("Fetching data from URL: %s  ", url)

	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		return -1.0, fmt.Errorf("failed to create request: %w", err)
	}

	req.Header.Set("Accept", "application/json")
	
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return -1.0, fmt.Errorf("request failed: %w", err)
	}
	defer resp.Body.Close()
	
	if resp.StatusCode != http.StatusOK {
		bodyBytes, _ := io.ReadAll(resp.Body)
		log.Printf("ERROR: API returned status %d for %s\nResponse: %s\n", resp.StatusCode, url, string(bodyBytes))
		return -1.0, fmt.Errorf("API returned status %d: %s", resp.StatusCode, string(bodyBytes))
	}

	var data   shelly3emStatusData
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return -1.0, fmt.Errorf("failed to decode response: %w", err)
	}

	// log.Println(data.TotalPower)
	wp_pwr := data.TotalPower
	return  wp_pwr, nil
}
